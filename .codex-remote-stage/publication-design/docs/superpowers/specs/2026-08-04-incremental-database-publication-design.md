# 独立运行库到统一主库的增量发布设计

## 1. 状态与决策

- 状态：已确认
- 日期：2026-08-04
- 目标：将各专项 Pipeline 运行库的业务成果持续发布到统一主库，Web 始终读取统一主库
- 选定方案：独立运行库 + 定时增量 Publisher
- 默认发布周期：10 分钟
- 当前首个来源：`run-underwater3/pipeline.db`
- 当前主库：`budget20.db`

已确认的核心决策：

1. Pipeline 不直接写线上主库，继续使用隔离的专项运行库。
2. Publisher 在运行期间定时增量发布，并在 Pipeline 正常结束时执行最终发布。
3. 新的成功结果可以覆盖旧结果；失败、空值或低质量结果不能覆盖已有成功结果。
4. 实体和实例按稳定自然键去重，不直接复用来源库内部 ID。
5. 增量发布只新增或更新，不自动删除主库记录。
6. Web 不动态切库，只读取统一主库。

## 2. 背景与问题

当前运行时存在两个相互独立的 SQLite：

- Web 进程显式读取 `budget20.db`；
- 水声 Pipeline 显式写入 `run-underwater3/pipeline.db`。

`--db` 参数决定每个进程的数据源。Pipeline 结束时只完成运行台账、报告、锁释放和数据库关闭，不存在跨库合并或发布步骤。因此运行库持续增长时，Web API 仍会稳定刷新旧主库；这不是浏览器缓存，而是数据流缺少发布边界。

独立运行库本身有价值：它隔离主题、预算、迁移、重试和故障，不让实验性或长时间任务直接影响线上查询。问题不在于隔离，而在于缺少从运行库到线上主库的受控发布流程。

## 3. 目标

### 3.1 功能目标

1. Web 在一个发布周期内看到专项运行的新页面、实体、实例和摘要。
2. 主库包含历史主库与所有已发布专项运行的统一业务成果。
3. 每条已发布记录可追溯到来源数据库、来源 run、来源键和发布批次。
4. Publisher 可中断、重试和断点续传，重复执行不产生重复数据。
5. Pipeline、Publisher、Web 可以独立启动、停止和升级。

### 3.2 正确性目标

1. 失败抓取不能覆盖主库成功页面。
2. 空正文、空摘要和错误状态不能覆盖已有有效内容。
3. 同一 URL、实体、实例和摘要在重复发布后仍只有一个当前版本。
4. 水位只在目标事务提交成功后推进。
5. 主库发布失败不影响运行库继续抓取。

### 3.3 非目标

1. 不让 Web 在请求级别同时查询多个 SQLite。
2. 不把两个库的 frontier、运行锁和重试队列合成一个调度队列。
3. 不在增量发布中自动删除主库内容。
4. 不追求秒级实时；默认允许约 10 分钟发布延迟。
5. 不在本设计中删除专项运行库或其备份。

## 4. 总体架构

```text
datasearch-worker
    |
    | 业务写入、重试、预算和运行台账
    v
专项运行库
    |
    | 只读一致性快照 + Outbox 增量
    v
datasearch-publisher
    |
    | 小批量幂等事务 + 索引维护
    v
统一主库
    |
    | 只读 HTTP/API
    v
datasearch-web
```

### 4.1 `datasearch-worker`

- 每个专项运行使用自己的数据库和输出目录；
- 独占该运行库的调度状态；
- 在业务事务提交时追加可发布事件；
- 不持有主库连接，不感知 Web 生命周期。

### 4.2 `datasearch-publisher`

- 只读一个或多个运行库；
- 是统一主库的唯一业务写入者；
- 每个来源同一时刻只允许一个发布任务；
- 根据来源水位读取、压缩并应用变更；
- 发布运行概况，维护全文/向量派生索引；
- 不修改来源业务表和调度状态。

### 4.3 `datasearch-web`

- 只读统一主库；
- 问答请求的 LLM 用量写入独立 Web runtime 账本，不写统一主库；
- 不再负责索引写入；
- 保留现有页面、分页、导出和查询 API；
- 增加发布状态、来源和延迟展示。

## 5. 发布事件与水位

### 5.1 来源 Outbox

运行库新增 append-only `publish_outbox`：

```text
seq            INTEGER PRIMARY KEY AUTOINCREMENT
event_type     TEXT NOT NULL
record_key     TEXT NOT NULL
run_id         TEXT
changed_at     TEXT NOT NULL
```

初始事件类型：

- `page_bundle`：页面、链接、标签和抽取的聚合发布单元；
- `entity_bundle`：实体、别名、页面关系、领域、实例和摘要的聚合发布单元；
- `reference_data`：领域和类别等稳定参考数据；
- `run_snapshot`：运行进度、队列和预算概况。

事件与对应业务写入处于同一来源事务。低频发布表通过 SQLite trigger 自动追加聚合事件，避免新增写入路径遗漏发布通知。高频 `links` 不逐条触发 Outbox；扩链批量写入和对应 `page_bundle` 由同一个应用事务提交，Publisher 再按 `url_hash` 读取该页面的全部链接，避免 Outbox 随出链数量爆炸。每日一致性任务按业务内容摘要扫描最近 24 小时记录，发现缺失事件时补写 Outbox 并告警。

Outbox 默认保留 90 天，并且只有事件已低于所有启用目标的确认水位、来源库已完成 online backup 时才能归档；运行期间不直接删除。

### 5.2 主库发布状态

主库新增：

#### `publish_sources`

- `source_id`：Publisher 分配的稳定 UUID；
- `display_name`：用于 Web 展示的来源名；
- `path_fingerprint`：规范化路径的摘要，不向 Web 暴露真实宿主路径；
- `enabled`、`created_at`、`last_seen_at`。

#### `publish_watermarks`

- 主键：`source_id`；
- `last_seq`：已提交到主库的最大 Outbox 序号；
- `last_published_at`；
- `last_batch_id`。

#### `publish_batches`

- `batch_id`、`source_id`；
- `seq_from`、`seq_to`；
- `status`：`running|done|failed`；
- 读取数、去重数、插入数、更新数、冲突数、跳过数；
- `started_at`、`finished_at`、脱敏错误摘要。

#### `published_run_snapshots`

- 主键：`source_id + run_id + captured_at`，按时间追加；
- `source_id`、`run_id`、`captured_at`；
- queued/fetching/done/skipped/blocked/failed；
- processed/inflight；
- LLM 花费和 Serper 调用；
- 运行状态与最近事件时间。

Web 使用每个 `source_id + run_id` 的最新快照；历史成本使用每个 run 的最终快照，未结束 run 使用最新快照，禁止将多次快照直接求和。

#### `publish_record_map`

- 主键：`source_id + table_name + source_key`；
- 保存目标业务键、来源更新时间、内容摘要和最近发布批次；
- 用于幂等判断、来源追踪和重复发布快速跳过。

#### `publish_entity_map`

- 主键：`source_id + source_entity_id`；
- 保存主库 `target_entity_id`、实体自然键和映射时间；
- 所有实体关系写入前必须先通过该表完成 ID 重写。

#### `published_record_history`

- 保存被替换记录的表名、目标键、旧/新内容摘要、旧/新来源、业务时间和发布批次；
- 页面正文不重复写入历史表，完整旧内容由来源库、主库 online backup 和不可变产物保留；
- 标签与摘要保存结构化旧值，便于审计覆盖决策。

#### `publish_conflicts`

- 保存无法自动决策的自然键冲突；
- 包含来源键、目标键、冲突类型、批次和脱敏字段摘要；
- 不保存凭据、完整 URL query、正文或密钥。

### 5.3 水位推进

Publisher 每轮：

1. 读取 `seq > last_seq` 的一段 Outbox；
2. 按 `event_type + record_key` 压缩重复事件，只保留该批次最新事件；
3. 在来源只读事务中获取事件对应的最新完整记录；
4. 在主库事务中应用 500–1000 个聚合事件；
5. 同一主库事务内写批次结果并更新 `last_seq`；
6. 提交后维护变更记录对应的派生索引。

如果进程在目标事务提交前退出，水位不变；如果事务已经提交，业务数据与水位同时存在。任何重跑都依赖幂等键和内容摘要，不依赖“上次大概执行到哪里”。

## 6. 首次全量发布

首次发布不能仅从 Outbox 开始，因为已有历史数据没有事件。流程为：

1. 对主库执行 SQLite online backup 和 `PRAGMA integrity_check`；
2. 将主库现有记录登记为 `legacy-budget20` 来源，建立初始 provenance，不改变业务内容；
3. 对运行库执行 online backup，得到一致性来源快照；
4. 记录快照内的最大 `publish_outbox.seq`；
5. 在主库副本上按表和稳定键分批执行全量回填；
6. 输出 dry-run 报告：插入、更新、冲突、跳过和预计索引变化；
7. 验证主库副本后，在正式主库执行同一发布计划；
8. 将来源水位设为快照中的最大 `seq`；
9. 从 live 运行库继续处理更大的 Outbox 序号。

全量回填期间 Pipeline 可以继续写 live 运行库。来源快照与后续 Outbox 共同保证快照之后的变更不会丢失。

## 7. 逐表发布策略

### 7.1 参考数据

`domains`、`categories` 按稳定业务 ID upsert。相同 ID 但定义不一致时记冲突并停止该记录，不自动重命名已有领域。

### 7.2 页面与链接

- `pages` 以 `url_hash` 为稳定键；
- 来源页面必须是成功状态，且正文/产物满足当前有效性约束，才能覆盖主库成功页面；
- 来源更新时间更新，或主库没有成功页面时，才执行更新；
- 失败、空正文、无效产物只进入来源历史，不覆盖主库；
- `links` 按其稳定复合键执行 `INSERT OR IGNORE`；
- 不因来源页面后来失效而删除主库链接。

覆盖前写 `published_record_history` 元数据，记录旧内容摘要、旧来源、旧时间、新来源和批次。完整正文不在主库重复存储；历史正文保留在来源库、主库备份和不可变产物中。

### 7.3 标签与抽取

- `page_labels` 按 `url_hash + provider` 去重；
- 只有可解析且字段完整的新标签可以覆盖；
- `page_extractions` 按 `url_hash` 去重，空结果不覆盖非空结果；
- 旧标签和抽取的内容摘要、来源及时间进入版本历史；
- 错误和重试细节仍保留在来源 `crawl_attempts`，主库只发布汇总状态。

### 7.4 实体与关系

- 实体自然键为 `kind + canonical_norm`；
- Publisher 建立来源 `entity_id` 到主库 `entity_id` 的映射；
- alias 规范化后去重；
- `page_entities`、`entity_domains` 在映射后写入；
- `mention_count`、`instance_count` 不从来源累加，发布后根据主库关系重新计算，避免重复发布导致计数膨胀；
- 同一自然键出现互斥 kind 时记冲突，不自动跨 kind 合并。

### 7.5 资产实例与聚合站

- 优先使用规范化 URL 作为实例稳定键；
- URL 不可用时使用 `entity + normalized_host + port + normalized_path`；
- 新的非空字段补全旧记录；
- 明确的新状态和更新时间可以更新旧状态；
- 空 host、空 port 或失败探测不能擦除已有有效地址；
- 聚合站以页面 `url_hash` 去重；listed endpoints 规范化后集合合并。

### 7.6 摘要

- GitHub、协议和领域摘要沿用各自业务主键；
- 只有 `status='ok'` 且正文非空的摘要可以发布；
- 新成功摘要按来源时间覆盖旧摘要；
- `error`、`summary_empty` 和预算停止不覆盖已有成功摘要；
- 旧摘要内容摘要、模型、来源和时间进入版本历史。

### 7.7 不进入业务合并的表

以下数据不直接写入主库现有同名调度表：

- `crawl_frontier`；
- `crawl_attempts`；
- `crawl_batches`；
- `runtime_locks`；
- `search_keywords`；
- `url_candidates`；
- 来源内部自增主键。

Web 所需的当前运行状态由 `published_run_snapshots` 提供。完整调度历史保留在来源运行库。

### 7.8 成本数据

来源预算不能与主库已有自增 ID 直接合并。本期不复制 `llm_spend` 明细，只发布 `published_run_snapshots` 中按来源/run 聚合的 LLM 花费与 Serper 调用。Web 的当前任务预算读取最新快照；统一历史成本对每个已结束 run 只取最终快照，对未结束 run 只取最新快照，避免重复计费。Web 问答自身产生的 LLM 用量写入独立 runtime 账本，仅供问答服务记账，不参与 Pipeline 发布数据合并。

## 8. 索引策略

- 初次全量发布后执行一次完整派生索引重建；
- 增量发布记录受影响的页面和实体键，只更新这些键对应的全文/向量索引；
- Publisher 在业务事务提交后执行索引阶段；
- 索引失败不回滚已发布业务数据，但发布状态标记 `index_pending`，后续任务继续补建；
- Web 只读索引，不再启动后台 reindex writer。

## 9. 调度、锁与并发

- 默认每 10 分钟触发一次；
- 同一 `source_id` 使用独占发布锁；
- 主库同一时刻只允许一个 Publisher 写事务；
- 主库保持 WAL，配置有限 `busy_timeout`；
- 每批事务有记录数和执行时间上限，避免长写锁影响 Web；
- Pipeline 正常结束时追加最终 `run_snapshot`；supervisor 调用 Publisher 的 `--once --drain`，但不把主库权限交给 worker，也不绕过同一锁和水位机制；
- 来源暂时不可读或主库繁忙时退避，不中断 worker。

## 10. Web 展示

Web 继续使用统一主库的现有内容 API，并增加：

1. 最近成功发布时间；
2. 当前来源与 run；
3. 来源最大 Outbox 序号、已发布水位和待发布事件数；
4. 发布延迟；
5. 当前抓取进度、队列、预算和最近事件时间；
6. 最近失败批次及脱敏错误摘要。

超过 20 分钟没有成功发布，或连续三个批次失败时，页面显示数据延迟告警。Web 展示 `display_name`，不展示真实宿主路径。

## 11. 错误处理与可观测性

### 11.1 失败分类

- `source_unavailable`：来源库不存在或暂时不可读；
- `source_schema_mismatch`：来源 migration 不受支持；
- `target_busy`：主库写锁超时；
- `record_conflict`：自然键无法唯一映射；
- `validation_failed`：批次后不变量不成立；
- `index_failed`：业务发布成功但派生索引待修复。

### 11.2 日志

每批记录：

- source/run/batch；
- seq 范围和积压；
- 读取、压缩、插入、更新、跳过和冲突数量；
- 各阶段耗时；
- 水位变化；
- 脱敏错误分类。

日志不得包含 API key、token、完整 URL query/fragment、页面正文或模型原始响应。

### 11.3 不变量

每批提交前后检查：

1. 主库成功页面不会被失败页面替换；
2. 自然键映射保持一对一；
3. 水位单调增加；
4. 同一批次重复执行后内容和计数不变；
5. 重新计算的实体计数与关系表一致；
6. 冲突记录不会被静默忽略。

## 12. 服务部署

目标部署拆分为：

- `datasearch-worker`：写专项运行库；
- `datasearch-publisher`：读运行库、写主库；
- `datasearch-web`：只读主库、写独立 runtime 账本并监听 Web 端口。

三个服务共享受控数据卷，但使用最小权限：

- worker 无主库写权限；
- Web 对统一主库无写权限，只能写与业务库隔离的 runtime 账本；
- Publisher 对来源只读、对主库读写。

当前 worker 与 Web 同处一个容器。迁移期间不得直接重启该容器中断正在运行的 Pipeline。先在旁路端口验证新的独立 Web/Publisher，再在运行结束或明确维护窗口完成端口切换。

## 13. 测试策略

### 13.1 单元测试

- 每类自然键规范化和冲突规则；
- 成功覆盖、失败不覆盖、空值不擦除；
- entity ID 映射和关系重写；
- Outbox 事件压缩；
- 水位和批次状态转换；
- 日志脱敏。

### 13.2 集成测试

使用两个临时 SQLite：

1. 全量回填后重复执行，目标无重复；
2. 增量批次执行两次，目标内容和水位不变；
3. 来源在发布期间继续写入，快照后的事件下一轮可见；
4. 在目标事务提交前注入失败，水位不推进；
5. 业务数据与水位同事务提交；
6. 主库锁竞争时退避且不影响来源；
7. 失败或空记录不覆盖已有成功记录；
8. 索引失败后可单独恢复。

### 13.3 生产副本验证

- 对主库和来源执行 online backup 与 integrity check；
- 在主库副本 dry-run 并保存计数报告；
- 抽样核对 URL、实体、实例、端口和摘要；
- 比较发布前后 Web API 页面数、实体数和分页稳定性；
- 验证 API 在一个发布周期内出现来源新增记录；
- 验证 Web 查询性能无明显回退。

## 14. 上线步骤

1. 增加发布 schema、Outbox 写入和 Publisher CLI；
2. 完成临时库测试和生产副本演练；
3. 备份正式主库并执行完整性检查；
4. 对正式来源执行首次 dry-run；
5. 在主库副本完成全量发布、索引重建和 Web smoke；
6. 对正式主库执行受控全量发布；
7. 启动 10 分钟 Publisher 定时任务；
8. 启动旁路只读 Web，确认发布状态和内容 API；
9. 在维护窗口切换 Web 端口/反向代理；
10. Pipeline 完成后执行最终发布并确认积压为零。

## 15. 回滚

1. 停止 Publisher，worker 不受影响；
2. Web 保持读取最后一次成功提交的主库；
3. 单批错误优先通过来源和水位幂等重放修复；
4. 若主库整体不可信，切回发布前 online backup；
5. 重新注册来源并从已验证水位或全量快照恢复；
6. 不删除或重置来源运行库。

## 16. 验收标准

1. 水声运行的新业务数据在 10 分钟发布周期后可由 Web API 查询；
2. Publisher 重复执行不会新增重复页面、实体或实例；
3. 失败记录不会覆盖主库成功记录；
4. 发布中断后可从最后提交水位继续；
5. Web 与 worker 可以独立重启；
6. Web 数据库连接为只读；
7. 当前运行状态与业务内容均可在 Web 查看；
8. 运行库、主库备份、发布批次和冲突记录形成完整审计链；
9. 全量测试、构建、双库集成测试和生产副本演练全部通过后才允许正式切换。
