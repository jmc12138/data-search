# Data Search 整体重构设计

## 1. 决策状态

采用整体重构方案 B，并使用 A/B 双实现切换策略：

- **A（Legacy）**：当前 `src/` 实现。重构开发期间保持可运行，作为功能、数据和外部接口
  的基准实现。
- **B（Next）**：在隔离目录中建设的新实现。开发期间不替换 A，不直接写 A 的数据库，
  不导入 A 的运行时代码。
- **切换原则**：B 通过功能矩阵、数据迁移、故障恢复、性能和人工验收后，一次性成为默认
  实现；随后删除 A 的工作区代码，但保留 Git tag、提交历史和数据库回滚包。

本工具由个人在可信内网使用。新架构首先保证运行稳健性、状态一致性、可恢复性和可观测性；
公网级安全加固不是当前主要目标。

## 2. 为什么要整体重构

当前问题不是单个文件过长，而是缺少统一的运行时所有权：

1. `pipeline.ts` 同时启动多个独立程序，但 crawl、extract、search、score 各自创建数据库
   连接、预算账本、watch loop、重试和关闭逻辑，编排器无法真正控制子任务生命周期。
2. `llm/usage.ts` 使用进程级可变 sink，并行任务会互相覆盖或清除费用记账。
3. `Promise.race` 超时只结束等待，不停止原任务；watchdog 可以在 worker 仍写入时关闭数据库。
4. 多张任务表使用不同且表达能力不足的状态枚举，没有统一租约、重试、错误分类和尝试历史。
5. `applySchema` 同时承担 PRAGMA、DDL、迁移、seed、派生回填和全量关系图同步，读取路径也会
   隐式写库。
6. `edges` 主键不包含 source，无法正确表达多个来源对同一关系的独立断言，也无法可靠撤销
   已过时的关系。
7. `server.ts`、`dashboard/data.ts` 和 `dashboard/page.ts` 混合路由、业务逻辑、查询、缓存、
   HTML、客户端脚本和生命周期，无法独立测试或替换。
8. provider、fetcher 和 classifier 大量读取全局 `settings`，使测试只能依赖模块级 mock，
   无法为单次运行提供隔离配置。

继续在这些边界上局部修补，会把同一套生命周期和状态机复制到更多模块。整体重构的价值是
建立唯一的任务模型、唯一的运行时和显式依赖方向，而不是单纯减少文件行数。

## 3. 设计目标

1. 所有后台工作由一个任务引擎调度，具有统一的领取、租约、重试、取消和关闭语义。
2. 同一个业务事件最多产生一次有效状态变更；进程崩溃或重启后任务可以安全恢复。
3. SQLite 只通过 repository 和 transaction boundary 访问；查询不会隐式迁移或重建数据。
4. provider、网络、浏览器、LLM、GPU 和数据库资源都有独立并发池及背压。
5. CLI、HTTP、Dashboard 和 Python 训练只依赖稳定 contract，不依赖基础设施实现。
6. B 必须能够从 A 的数据库快照迁移，并通过自动化对照证明外部功能等价。
7. 最终仓库只保留 B，不长期维护两个生产实现。
8. 核心面向通用资源接入，而不是只面向 HTML Page；以后增加 API、文件、RSS、Git 仓库或
   测绘来源时，不需要修改 scheduler 和通用任务状态机。

## 4. 非目标

- 不拆成微服务，不引入 Kafka、Redis、PostgreSQL 或外部任务队列。
- 不因重构改变分类体系、抓取目标或产品功能范围。
- 不追求逐字节相同的日志、时间戳、随机 ID 或 LLM 自然语言文本。
- 不重写已经通过特征测试证明正确的纯函数和算法；它们会迁移到新边界并接受新测试。
- 自动化对照不调用付费 API，使用录制响应和 fake provider。
- 第一版只实现 A 已有的网页和 PDF 能力；API、文件、RSS、Git 等先定义扩展契约和测试模块，
  不提前实现尚无实际需求的业务逻辑。
- 第一版不提供运行时动态加载第三方插件。模块采用编译期显式注册，避免插件版本和加载安全
  复杂度影响个人工具的稳健性。

## 5. 总体架构

采用模块化单体。依赖方向只能由外向内：

```text
interfaces (CLI / HTTP / Dashboard)
                  |
                  v
             application
                  |
                  v
                domain

infrastructure --实现--> application 定义的端口
runtime        --调用--> application 用例和任务 handler
```

开发期间目录结构：

```text
src/                         A：现有实现，开发期只接受必要的基准测试修复
next/
  src/
    domain/                  实体、值对象、任务状态机、领域错误
    application/             用例、任务 handler、端口接口、流水线图
    runtime/                 scheduler、worker pool、租约、重试、取消
    modules/
      web/                   网页发现、抓取、HTML 解析和链接扩展
      pdf/                   PDF artifact 解析
      test-source/           仅用于证明扩展边界的测试模块
    infrastructure/
      sqlite/                migration、repository、transaction、projection
      providers/             DeepSeek、GLM、Qwen、Serper、Tavily adapter
      web/                   HTTP fetch、robots、proxy、Playwright
      search/                FTS、向量索引、关系图查询
      files/                 页面制品和模型制品存储
    interfaces/
      cli/                   命令解析和 exit code
      http/                  路由、输入校验、响应 DTO
      dashboard/             查询 presenter、静态资源
  test/                      B 的 unit、integration、failure、E2E 测试
contracts/                   A/B/Python 可共享的版本化 schema 与固件
tools/parity/                A/B 对照、数据库快照、规范化比较和报告
```

A 与 B 不得相互导入实现。可共享内容限于 `contracts/` 中的 JSON Schema、常量协议、录制响应
和测试输入。该规则通过 import boundary 测试强制执行。

最终切换时删除旧 `src/`，把 `next/src/` 和 `next/test/` 提升为正式目录，同时清理临时的
`:next` scripts 和 parity 适配层。

### 5.1 通用资源接入模型

核心数据流从 Page 提升为五层模型：

```text
Source -> Resource -> Artifact -> Document -> Facts
```

- **Source**：产生待处理资源的来源，如种子文件、搜索、sitemap、RSS、API 或测绘平台。
- **Resource**：一个可领取的外部对象引用，可以是 URL、文件、仓库或 API endpoint；标识和
  规范化规则由对应 adapter 定义，不强迫所有资源伪装成 URL。
- **Artifact**：获取后的不可变原始制品，如 HTML、PDF、JSON、图片或仓库快照。优先按内容
  哈希存储，任务表只保存引用。
- **Document**：从 artifact 解析出的统一文档，包含标题、文本、链接、media type、语言和
  结构化元数据，供分类与抽取使用。
- **Facts**：软件、协议、资产、领域和关系等经过校验的业务事实，继续使用各自的类型化表，
  不塞进一个通用 JSON 大表。

该分层把“如何发现”“如何获取”“如何解析”和“如何理解业务事实”分开。新增数据源通常只
增加一个 SourceAdapter；新增格式只增加 FetchAdapter 或 DocumentParser；不会修改任务引擎。

## 6. 统一任务引擎

### 6.1 流水线图

```text
DISCOVER_RESOURCE
  -> FETCH_RESOURCE
     -> PARSE_ARTIFACT
        -> CLASSIFY_DOCUMENT
           -> EXTRACT_FACTS
              -> GENERATE_KEYWORDS -> SEARCH -> SCORE_RESOURCE -> FETCH_RESOURCE
              -> ENRICH_GITHUB
              -> SUMMARIZE_PROTOCOL
              -> SUMMARIZE_AGGREGATOR
              -> UPDATE_SEARCH_INDEX
```

各阶段不再拥有 watch loop。handler 接收显式 `TaskContext` 和类型化 payload，返回类型化结果；
任务引擎负责调度、状态转换、重试和下游任务创建。

### 6.2 任务状态机

```text
pending -> processing -> succeeded
                    |-> retry_wait -> pending
                    |-> failed
                    |-> cancelled
```

状态约束：

- `pending` 只能通过原子 claim 进入 `processing`。
- claim 同时写入 `lease_owner`、`lease_until` 和 attempt。
- 只有租约 owner 可以完成、重试或取消该 attempt。
- worker 崩溃后，过期租约由 recovery sweep 恢复到 `retry_wait`。
- `subject_key + task_kind` 构成业务幂等键，重复生产不会重复执行已成功工作。
- 每次状态变化写入 append-only attempt/event 记录，便于恢复和审计。

### 6.3 结构化并发

一个 `RunScope` 拥有本次运行的：

- 根 `AbortController`
- 数据库 session
- usage recorder 和预算
- worker pools
- browser、BGE worker 和 provider client
- 临时文件和指标 collector

父 scope 结束前必须等待所有子任务结束。超时会触发 abort 并等待资源实际释放，不能只用
`Promise.race` 假装任务已经停止。所有关闭逻辑幂等，并按“停止领取、取消在飞、等待结束、
flush event、关闭资源”的顺序执行。

### 6.4 资源池和背压

按资源类型分别限流：

- `network-static`：静态 HTTP 抓取
- `browser-render`：Playwright 页面
- `classifier-local`：Qwen/Triton
- `embedding-local`：BGE worker thread
- `llm-paid`：DeepSeek/GLM
- `search-paid`：Serper/Tavily
- `sqlite-write`：短事务串行写入

调度器根据队列深度、预算和资源池容量决定是否领取任务。下游积压达到高水位后，上游暂停
领取，避免 crawl 无限生产导致内存、数据库和费用失控。

### 6.5 类型化模块注册

任务引擎不能维护随功能增长而膨胀的中央 `switch(task.kind)`。每个模块通过编译期
`TaskRegistry` 显式注册能力：

```typescript
interface TaskDefinition<P, R> {
  kind: TaskKind;
  payloadVersion: number;
  payloadSchema: Schema<P>;
  resultSchema: Schema<R>;
  resourceClass: ResourceClass;
  retryPolicy: RetryPolicy;
  idempotencyKey(payload: P): string;
  handle(context: TaskContext, payload: P): Promise<R>;
  next(result: R): NewWorkItem[];
}

interface PipelineModule {
  name: string;
  taskDefinitions(): TaskDefinition<unknown, unknown>[];
  migrations(): Migration[];
}
```

模块可以贡献任务定义和版本化 migration，但不能直接控制 scheduler。HTTP route、Dashboard
read model 等 interface 扩展由各自 registry 管理，不混入任务模块。注册表在进程启动时冻结，
重复 task kind、迁移版本冲突或 schema 不完整会使启动立即失败。

## 7. 新数据模型

### 7.1 运行与任务

`pipeline_runs`

- `run_id`、`mode`、`status`
- `started_at`、`finished_at`、`heartbeat_at`
- `config_snapshot_json`、`budget_usd`
- `stop_reason`、`error_summary`

`work_items`

- `work_id`、`run_id`、`task_kind`、`subject_key`
- `status`、`priority`
- `lease_owner`、`lease_until`
- `attempt_count`、`next_attempt_at`
- `payload_json`、`result_ref`
- `created_at`、`updated_at`、`finished_at`
- 唯一键：`run_id + task_kind + subject_key`

`work_attempts`

- `attempt_id`、`work_id`、`worker_id`
- `started_at`、`finished_at`、`outcome`
- `error_code`、`error_message`、`retryable`
- `metrics_json`

payload 使用 versioned Zod/JSON Schema 校验。任务状态、租约和查询字段保持为普通列，不把需要
索引或事务判断的状态藏进 JSON。

### 7.2 费用和外部调用

`usage_events` 是不可变事件表：

- `event_id`、`run_id`、`work_id`
- `provider`、`model`、`operation`
- `input_units`、`output_units`、`cost_usd`
- `provider_request_id`、`created_at`

预算只聚合 `usage_events`，不再依赖进程级 sink。provider request ID 或本地 request hash
用于防止重试响应被重复记费。

### 7.3 资源、制品和文档

`resources`

- `resource_id`、`resource_kind`、`canonical_key`
- `source_kind`、`source_ref`
- `display_uri`、`metadata_json`
- `first_seen_at`、`last_seen_at`
- 唯一键：`resource_kind + canonical_key`

`artifacts`

- `artifact_id`、`resource_id`、`content_hash`
- `media_type`、`byte_length`、`storage_ref`
- `fetch_metadata_json`、`created_at`

`documents`

- `document_id`、`artifact_id`、`parser_kind`、`parser_version`
- `title`、`text_ref`、`language`、`metadata_json`
- `content_hash`、`created_at`

artifact 不可变；同一 resource 可以随时间产生多个 artifact。document 记录 parser version，
解析器升级后可以从已有 artifact 重建，无需重新访问外部来源。需要检索或约束的字段保持为
普通列；只把格式特有、无需通用查询的元数据放入 JSON。

### 7.4 领域事实和关系

保留 pages、labels、extractions、entities、asset instances、summaries 等事实概念，但统一：

- 主键和值对象格式
- `created_at/updated_at/source_run_id`
- repository 命名和 upsert 语义
- 外部 JSON 的校验边界

关系拆成：

- `relation_assertions`：包含 source 的独立断言，主键包含完整关系和 source。
- `relations`：从 assertions 生成的查询投影，保存聚合后的 confidence 和来源集合。

生产者只替换自己的 assertions，不能删除其他来源的证据。

### 7.5 schema 管理

数据库启动流程严格分离：

1. `configureConnection`：busy timeout、WAL、query-only 等连接参数。
2. `migrate`：按版本执行一次的事务迁移。
3. `seedReferenceData`：版本化的代码拥有数据。
4. `rebuildProjection`：显式命令或任务，绝不由普通读取隐式触发。

## 8. Application 和基础设施边界

核心端口示例：

```typescript
interface WorkQueue {
  claim(input: ClaimRequest): ClaimedWork[];
  succeed(input: CompleteRequest): void;
  retry(input: RetryRequest): void;
  fail(input: FailRequest): void;
  recoverExpired(now: Instant): number;
}

interface UsageRecorder {
  record(event: UsageEvent): void;
  spent(runId: RunId): Money;
}

interface SourceAdapter {
  discover(context: SourceContext, signal: AbortSignal): AsyncIterable<ResourceRef>;
}

interface FetchAdapter {
  supports(resource: ResourceRef): boolean;
  fetch(resource: ResourceRef, signal: AbortSignal): Promise<ArtifactRef>;
}

interface DocumentParser {
  supports(artifact: ArtifactDescriptor): boolean;
  parse(artifact: ArtifactRef, signal: AbortSignal): Promise<DocumentDraft>;
}

interface FactExtractor {
  supports(document: Document): boolean;
  extract(document: Document, signal: AbortSignal): Promise<FactBatch>;
}

interface SearchProvider {
  search(input: SearchRequest, signal: AbortSignal): Promise<SearchResult>;
}
```

所有 adapter 通过构造函数接收配置，不读取全局 `settings`。外部响应在 adapter 边界通过 Zod
校验，application 只处理内部类型。错误统一为带 `code`、`retryable`、`cause` 的结构化错误。
adapter 选择由 registry 根据 capability 完成；没有匹配能力时产生明确的 terminal error，
而不是静默跳过。

## 9. 外部接口兼容

### 9.1 CLI

在 `contracts/cli-contract.json` 固化：

- 命令和参数名称
- 默认值
- exit code
- stdout/stderr 的机器可识别部分
- 输出文件和数据库副作用

B 开发期间新增 `:next` scripts，例如 `pipeline:next`、`dashboard:next`。最终切换后，原脚本名
指向 B，`:next` 名称删除。

### 9.2 HTTP 和 OpenAI 兼容端点

通过 contract tests 固化：

- method、path、query/body schema
- status code 和 JSON/SSE 响应结构
- pagination、排序和错误格式
- `/v1/models` 与 `/v1/chat/completions` 的兼容字段

允许修复明确 bug，但每个差异必须进入 parity allowlist，并说明“旧错误行为”和“新预期行为”。

### 9.3 Dashboard

Dashboard 改为静态客户端资源和独立查询 API，不再使用单个巨大模板字符串。功能对照以用户
工作流为准：概览、筛选、分页、详情、搜索、导出、重建索引和富集任务都必须保留。视觉像素
无需完全相同，但字段、交互结果和可访问数据必须等价。

### 9.4 Python 训练

训练代码保持 Python 包，但只依赖 `contracts/` 中的版本化 label、dataset 和 prediction
schema。修复多进程评估 gather，训练、离线评估、预测和 Triton serving 使用同一运行配置。

## 10. A/B 开发和对照机制

### 10.1 数据隔离

- A 继续使用现有数据库。
- 通过 SQLite online backup API 创建一致性快照，不能在 WAL 活动时直接复制主文件。
- B 的迁移器只操作快照，输出独立 `search-v2.db`。
- parity 工具以只读方式比较 A snapshot 和 B database。
- 开发阶段禁止 A/B 同时写同一个数据库。

### 10.2 外部调用重放

为 HTTP、LLM、Serper、Tavily、GitHub 和分类服务建立脱敏录制固件。A 与 B 使用完全相同的
输入及响应重放，消除网络变化、LLM 随机性和费用对结果的影响。固件记录请求签名、响应体、
status、延迟和错误类型，但不保存 API key。

### 10.3 等价性分类

对照不是简单逐字节 diff，而是按语义分三类：

1. **必须完全相同**：实体 ID、URL 规范化、队列幂等键、CLI exit code、HTTP schema、label
   contract、数据集 split。
2. **规范化后相同**：忽略时间戳、随机 run ID、日志顺序后的表数据、JSON、CSV 和指标。
3. **允许有界差异**：搜索排序、浮点分数、自然语言摘要。必须满足预先定义的 top-k overlap、
   recall 和字段完整率门槛。

所有允许差异写入版本控制的 allowlist，不能在测试中临时忽略。

## 11. 测试策略

### 11.1 A 的特征测试

在不改变 A 行为的前提下，先捕获现有公共契约和关键数据结果。特征测试是 B 的等价基线，
不是对旧内部结构的认可。

### 11.2 B 的测试层次

1. **Domain unit**：任务状态机、预算、ID、URL 和关系聚合纯逻辑。
2. **Repository integration**：临时 SQLite、多连接 claim、租约、迁移幂等和事务回滚。
3. **Handler contract**：fake adapter 下每个任务的输入、输出、重试分类和下游任务。
4. **Runtime failure**：进程中止、lease expiry、429、timeout、malformed JSON、SQLite busy、磁盘
   写失败、客户端断开和 graceful shutdown。
5. **E2E replay**：从 seed 到 dashboard/search index 的完整离线流水线。
6. **A/B parity**：CLI、HTTP、数据库、导出、搜索和训练 contract 对照。
7. **Extension contract**：注册一个仅测试用 Source、Fetch 和 Parser 模块，不修改 runtime，
   即可完成 `Resource -> Artifact -> Document` 并生成下游任务。

### 11.3 稳健性门槛

- 同一 work item 不会被两个连接同时成功 claim。
- 任意 handler 在关键事务前后崩溃，重启后都不会丢任务或重复有效副作用。
- 超时后不存在延迟写库，数据库只在全部 scope 结束后关闭。
- 连续 429 或 5xx 遵守退避和最大尝试次数，不出现 busy loop。
- 连续三次完整离线 pipeline replay 的最终规范化数据一致。
- 运行中队列、usage、attempt 和 run 状态可以解释每个任务当前所处位置。
- 新增测试模块时不修改 scheduler、work repository 或通用 schema；禁用该模块后，其他模块
  的任务领取和恢复行为不变。

## 12. 性能和可观测性

基线在 A 上采集，B 至少满足：

- 相同离线固件下，总运行时间不劣于 A 的 120%。
- SQLite busy/retry 次数低于 A，`queueStats` 不产生写事务。
- Dashboard 200 行分页使用固定数量的批量查询，不出现逐行 N+1。
- 空闲 scheduler 不持续轮询写库，CPU 使用接近空闲。
- 每个 run 提供阶段吞吐、队列深度、attempt outcome、重试原因、费用和资源池占用指标。

性能门槛使用固定硬件、固定固件和多次运行中位数，不能用单次手工观察代替。

## 13. 实施阶段

### 阶段 0：冻结 A 基线

- 建立功能清单和 parity matrix。
- 补 CLI、HTTP、数据库和导出的特征测试。
- 建立 provider 录制/重放固件。
- 采集性能和失败恢复基线。

退出条件：所有对外功能都存在可执行的基准证据。

### 阶段 1：B 工程骨架和 contract

- 创建 `next/`、依赖边界和独立 build/test scripts。
- 定义 domain ID、错误、task payload、通用资源模型和接口 contract。
- 实现 TaskRegistry、模块冲突校验和 test-source 扩展测试。
- 禁止 B 导入 A 实现。

退出条件：空 B 应用可构建、测试，边界检查生效。

### 阶段 2：数据库和 repository

- 实现 versioned migration、online backup、A-to-B migrator。
- 实现 run、work、attempt、usage 和 relation repository。
- 完成多连接、崩溃点和迁移幂等测试。

退出条件：旧数据库快照可以无损迁移并生成 parity 报告。

### 阶段 3：统一 runtime

- 实现 scheduler、resource pools、lease recovery、retry policy 和 RunScope。
- 建立 deterministic clock、ID、fake provider 和 failure injection。

退出条件：故障测试覆盖 claim 到完成的每个状态转换。

### 阶段 4：迁移流水线 handler

按依赖顺序迁移：web source、fetch、HTML/PDF parser、classify、extract、keyword、search、
score、enrich、summary、index。每个 handler 完成后都运行独立 contract test 和小型闭环
replay。API、文件、RSS 和 Git 只运行扩展 contract，不在本阶段实现实际 adapter。

退出条件：B 可以离线完成完整发现闭环。

### 阶段 5：查询、CLI、HTTP 和 Dashboard

- 重建 search/read model，批量化看板查询。
- 实现兼容 CLI 和 HTTP adapter。
- 拆分 Dashboard 静态资源并恢复全部工作流。

退出条件：对外 contract tests 和浏览器工作流通过。

### 阶段 6：训练 contract 和工具链

- 统一 TypeScript/Python schema。
- 修复分布式评估。
- 恢复 dataset、train、evaluate、predict 和 Triton contract tests。

退出条件：远端容器中的训练单元及小型推理测试通过。

### 阶段 7：A/B 影子验证

- 使用同一数据库快照、输入和录制响应运行 A/B。
- 生成数据、接口、搜索、性能和故障恢复报告。
- 清空所有未批准差异。
- 连续完成三次完整 replay。

退出条件：切换门禁全部为绿色，用户批准切换。

### 阶段 8：一次性切换和删除 A

- 停止 A，创建数据库 online backup 和 Git tag `legacy-final`。
- 在副本上再次执行迁移并验证，再迁移正式数据库。
- 把默认 scripts 和入口切换到 B，运行 smoke 和关键工作流。
- 观察一个完整运行周期；失败则恢复 A 和数据库 backup。
- 稳定后删除旧 `src/`，提升 `next/`，删除兼容临时代码和 `:next` scripts。

退出条件：仓库只保留 B，完整测试、构建、远端验证和数据核对全部通过。

## 14. 切换门禁

删除 A 前必须同时满足：

1. parity matrix 中所有功能为 `equal` 或具有用户批准的差异说明。
2. A 数据库快照迁移后，核心事实表无数据丢失，关系和索引可以重建。
3. CLI 和 HTTP contract 全部通过，Dashboard 核心工作流完成浏览器验证。
4. 稳健性故障套件全部通过，连续三次完整 replay 一致。
5. B 的性能达到已定义门槛，没有新的无界内存、busy loop 或 N+1。
6. 回滚脚本在副本上演练成功，`legacy-final` tag 和数据库 backup 可用。
7. 用户明确批准最终切换。

## 15. 删除 A 后保留的回滚能力

删除是指默认分支工作区不再维护旧实现，不是抹除历史：

- Git tag `legacy-final`
- 最终 A 数据库只读 backup
- A-to-B migration report
- 切换时的配置快照和依赖 lockfile
- parity 及性能报告
- 明确的回滚操作说明

确认 B 稳定后，不在主分支保留 legacy 目录或双写开关，避免以后继续维护两套实现。

## 16. 风险与控制

| 风险 | 后果 | 控制措施 |
|---|---|---|
| A 的隐式行为未被发现 | B 功能缺失 | 先建功能矩阵和特征测试，最后人工验收 |
| A/B 共用数据库产生互相污染 | 对照失真或数据损坏 | online backup、独立 B 数据库、禁止开发期双写 |
| 外部服务结果不稳定 | 无法判断代码差异 | 脱敏录制/重放，固定 clock 和 ID |
| 大重构长期无法切换 | 永久维护两套代码 | 阶段退出条件、B 禁止依赖 A、一次性切换门禁 |
| schema 迁移错误 | 真实数据丢失 | 只在副本演练、事务迁移、计数与 checksum、可回滚 backup |
| 为通用性过度设计 | 复杂度超过个人工具收益 | 模块化单体、SQLite、明确端口，不引入分布式基础设施 |
| 扩展接口只在纸面成立 | 新功能仍需修改核心 | test-source 模块必须在不修改 runtime 的前提下完成全链路 |

## 17. 设计结论

本次重构的核心不是把大文件机械拆小，而是让任务、资源、数据库和费用都只有一个明确所有者。
A 在开发期提供可信基准，B 在隔离环境中完整重建；通过自动化语义对照和故障测试后一次切换，
最后删除 A。通用资源模型和类型化 registry 让新增网页、API、文件、RSS、Git 或其他来源时
只增加模块，不修改 scheduler。该方式同时满足“完整重构”“不在开发期间失去可用版本”和
“后续可持续接入新能力”三个要求。
