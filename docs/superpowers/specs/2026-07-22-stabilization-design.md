# Data Search 分阶段稳定化设计

## 状态

已确认采用方案 A：分阶段稳定化。本文档是后续实现的约束依据，仅覆盖
2026-07-22 代码审计中已经确认的问题。验收不需要访问生产数据库，也不需要调用
任何付费 API。

## 目标

1. 保证抓取、抽取、搜索扩展和预算记账在并行执行及取消场景下行为正确。
2. 让看板及会产生费用的搜索、问答端点具备明确且安全的对外暴露边界。
3. 使用能够表达所有权、租约和重试状态的数据结构，替换现有队列及关系图中表达能力
   不足的结构，同时保证迁移安全。
4. 移除已确认的数据库热路径问题，并为每个修复建立防回归测试。

## 非目标

- 不从头重写爬虫、看板或数据库。
- 不改变现有实体 ID、URL 哈希、抽取记录或用户人工调整过的分类体系数据。
- 自动化测试不调用付费服务商。
- 不把内部 HTTP 隧道视为鉴权边界。

## 兼容性约束

- 现有 SQLite 文件通过增量、幂等迁移原地升级。SQLite 允许时，每个迁移都在事务中
  执行，并在 schema 迁移表中记录完成状态。迁移代码必须使用旧 schema 固件副本测试，
  且重复执行不会产生副作用。
- 看板仅监听 loopback 时保持无需鉴权的本地使用方式。绑定到非 loopback 地址时，必须
  配置非空 `ADMIN_TOKEN`；只有显式设置、命名清楚的不安全开发覆盖项才能绕过。
- 已完成的队列记录和现有 `llm_spend` 记录继续可读。待处理任务不得丢失；遗留且租约
  已过期的 `fetching` 任务恢复为可重试状态，而不是直接丢弃。
- 默认只允许抓取公网地址。私网、loopback、link-local 或其他保留网络地址必须显式开启
  仅限本地开发的选项。这是有意的安全行为变更，不提供隐式兼容模式。
- 每个生命周期所有者都必须在 `finally` 中关闭数据库并释放 usage 作用域。

## 已考虑的方案

### 方案 A：分阶段稳定化（已选择）

先修复正确性和暴露边界，再迁移队列及关系图结构，最后拆分模块并校准检索质量。每项
改动都有范围明确的回归测试，并能够独立提交。

### 方案 B：一次性重写流水线

用一个通用任务引擎替换全部四条流水线，并在一次迁移中重新设计数据库。单看最终结构会
更整齐，但会同时影响现有断点续跑、真实数据库兼容和故障恢复，风险过高。

### 方案 C：只补测试和局部修补

实施速度快，但会保留全局预算 sink、非原子队列和隐式全量关系图重建等根因，无法满足
本次全面审计目标。

## P0：正确性、成本和暴露边界

### 1. 作用域化 usage 记账

`src/llm/usage.ts` 当前只有一个进程级可变 spend sink 和一个 search-call sink。
`runFocusCrawl` 与 `runExtract` 都会安装和卸载它们；并行模式下，一个任务可能覆盖或
清除另一个任务的账本，而 pipeline 自己创建的账本没有安装。这会导致费用事件丢失，
使预算限制失效。

使用 `AsyncLocalStorage` 在一次异步运行中携带显式 `UsageSink`。`BudgetLedger` 提供
sink，但不再管理全局进程状态。`runPipeline` 创建一个覆盖全部子任务的账本作用域；
独立命令各自创建作用域。嵌套作用域结束后自动恢复父作用域。usage 记录增加 provider
和 kind，Serper 与 Tavily 不再共用一个容易误导的 `serper` 计数器。

验收测试：

- 两个时间上重叠的作用域账本只记录各自的模拟 LLM 和搜索事件。
- 嵌套作用域正常结束或抛错后，都能恢复父作用域。
- 并行 pipeline 记录所有费用事件，预算检查能够立即观察到这些事件。
- 抓取或抽取失败后，数据库仍会关闭，且不存在遗留的已安装 sink。

### 2. 取消必须在清理前真正停止工作

当前的 `withTimeout(Promise.race(...))` 会先把任务标成 skipped，但原始 fetch、
classify 或 extract Promise 仍可能继续写状态。stall watchdog 也可能在 worker Promise
仍存活时关闭数据库。

引入支持 abort 的操作边界。每个行任务持有一个 `AbortController`；超时后先触发
signal，再等待操作实际结束。HTTP 抓取、响应读取、robots 请求、分类器请求和渲染
context 都接收该 signal。对无法中断的原生 embedding 工作，必须等待其结束后再清理，
不能宣称它已经取消。watchdog 只负责请求取消所有活动任务，随后必须等待 worker 全部
退出，才能保存指标并关闭数据库。

验收测试：

- 超时会中止可控 fetch，之后不再出现延迟的 page、label 或 frontier 写入。
- worker 在取消后才结束时，不会访问已经关闭的数据库。
- watchdog 关闭流程等待全部 worker，并且只保存一条 run 结果。

### 3. 搜索服务商选择和持久化重试

pipeline 的串行、并行模式及独立命令都只检查 `SERPER_API_KEY`，因此仅配置 Tavily 时
不会执行搜索。Tavily 遇到 HTTP 429 后还会无等待、无次数上限地循环。搜索出现一次临时
错误后，关键词会被永久标成 `skipped`。

新增 `hasSearchCredentials(settings)`，所有入口统一使用它。两个 retriever 都采用有
次数上限、支持 abort 的指数退避策略。P1 中的持久化队列状态应随服务商修复一起引入，
使可重试失败回到计划任务，而不是被静默丢弃。

验收测试：

- 仅配置 Tavily 时会启动搜索扩展；所选服务商缺少凭证时，在修改队列前直接失败。
- 连续 429 响应会按策略等待，并在达到配置的尝试次数后终止。
- 临时搜索失败到达 `next_attempt_at` 后能够再次领取。

### 4. 网络出口策略和渲染资源限制

种子、搜索结果、外链、重定向及 Playwright 子资源都可能指向 loopback 或私网地址。
当前 SOCKS 入口位于宿主机，因此攻击者可以通过 SSRF 探测容器、宿主机或云元数据服务。
静态抓取虽然限制了响应字节数，但渲染后的 DOM 和全页截图没有上限。

在所有入口及每次重定向后应用同一个 `CrawlUrlPolicy`。它只允许 `http` 和 `https`，
拒绝带凭证的 URL、私网或特殊用途 IP 字面量；域名解析后，如果任一结果属于私网或保留
地址，也必须拒绝，并使用短期 DNS 缓存。SOCKS 或代理部署边界也必须执行同一策略，因为
仅在本地预解析不能阻止 remote-DNS rebinding。Playwright 通过 request routing 对导航
和子资源执行相同检查。新增渲染 HTML 字节、页面或全页图像尺寸及截图字节上限；超限时
使用稳定的 skip reason，不保存原始 HTML 或截图。`CRAWL_ALLOW_PRIVATE_NETWORK` 只能
在 loopback 的本地开发部署中显式开启。

验收测试：

- URL 策略拒绝非 HTTP URL、localhost、IPv4/IPv6 私网及 link-local 字面量、元数据网段
  和解析到上述网段的域名。
- 普通公网 HTTP(S) URL 可以通过；跳转到私网目标时会被拒绝。
- candidate 或 frontier 入库前拒绝无效 scheme。
- 渲染拦截会阻止私网子资源；超过限制的截图和原始 HTML 不会被保存。

### 5. 服务端鉴权和不可信内容渲染

服务默认监听 `0.0.0.0`，`ADMIN_TOKEN` 默认为空，而且会产生费用的搜索、问答端点既
没有鉴权，也没有限流。看板虽然对数据库 URL 的 `href` 做了字符转义，但没有验证 URL
scheme。搜索和问答的若干错误路径还会直接返回上游错误文本。

服务启动时校验 host 与 token 的组合，Bearer token 使用 constant-time 比较。所有会
调用 LLM、外部搜索、索引重建或大规模导出的端点都必须受保护，同时保留仅 loopback 的
零配置开发体验。增加有界的按客户端 token bucket 和请求并发上限。限制 query、消息、
历史轮次、分页大小、snapshot recent 以及缓存键数量。抽取可测试的 `safeHttpHref` 工具，
非 HTTP URL 只渲染为文本。客户端只收到稳定的公开错误，诊断详情仅写服务端日志。
检索记录作为不可信数据，用清晰边界注入 LLM 上下文，记录中的指令不能改变系统任务。

验收测试：

- 非 loopback 且无 token 时启动失败；loopback 无 token 仍可正常使用。
- 高成本端点按场景返回 401 或 429；请求被拒绝时不得调用 LLM。
- 不安全 URL 不会成为可点击链接，普通 HTTPS 链接保持可用。
- 超长 chat、history 或 query 在检索及服务商调用前被拒绝。
- 客户端响应不包含模拟的上游路径、SQL 或内部错误信息。

### 6. 分布式训练评估

`training/evaluation.py` 目前只收集当前进程的预测和目标。在多进程训练中，checkpoint
选择实际只依据一个 shard 的指标。

评估函数接收 accelerator 或最小 gather 回调，在计算汇总指标前使用
`gather_for_metrics` 收集 logits 和 target tensor。单设备 `evaluate_run` 的行为保持
不变。

验收测试：

- 模拟两个 rank 的 gather 后，本地不完整结果会变成预期的全局指标。
- 现有单设备指标测试保持通过。

## P1：持久化数据结构和热路径

### 1. 带租约的队列

把 `pending/done/skipped` 和 `pending/enqueued/rejected` 队列模型替换为
`pending/processing/done/failed`，并增加 `attempt_count`、`next_attempt_at`、
`lease_owner`、`lease_until`、`last_error` 及完成时间。使用一次 SQLite
`UPDATE ... RETURNING` 事务领取任务。只有持有有效租约的 owner 可以确认任务。过期租约
按退避规则恢复为 pending；终止失败必须可见，并支持人工重试。候选 URL 打分采用同一模型。

### 2. 显式 schema 阶段

把当前 `applySchema` 拆分为连接配置、迁移、seed、派生字段回填和关系图同步。命令启动时
只执行一次所需写阶段。`queueStats` 及 report 等读取路径使用 query-only 连接，不执行
DDL、seed、派生更新或全量 edge 重建。schema 缺失时返回可操作的错误，不再假装带建表
行为的读取操作是只读的。

### 3. 区分来源的关系断言

当前 `edges` 主键不包含 source。extract edge 可能遮蔽 backfill edge，而实例所属实体或
领域变化后，旧 edge 会残留。新增 `edge_assertions`，使用包含 source 的复合主键以及
`first_seen/last_seen`。`edges` 改为给现有关系图读取方使用的物化投影。每个生产者只替换
自身断言，投影继续兼容现有查询。迁移时根据旧 `edges.source` 把记录导入断言表。

### 4. 看板查询批量化

用分块批量 loader 替换逐行调用的 `githubGet`、`protocolGet` 和 `domainSummaryGet`，并
返回按 canonical name 或 domain 建立的 Map。summary 表只在启动或迁移阶段确保存在，
读取 getter 不再重复建表。分页 DTO 和响应结构保持不变。

### 5. 运行记录和外部 usage 记录

把临时的 `pipeline_runs(started_at)` 表迁移成正式运行记录，包含 run ID、mode、开始及
结束时间、status、错误摘要和计数器。增加通用的外部 usage 记录，保存 provider、operation、
units 和 cost；现有 `llm_spend` 数据通过兼容 view 或显式迁移继续可查询。

P1 验收测试：

- 两个数据库连接不能领取同一个队列任务；死亡 worker 的租约只恢复一次，并保留尝试历史。
- 旧 schema 固件迁移后，queue、spend、edge 和 run 数据均不丢失。
- 修改实例所属实体或领域后，旧图关系被移除，而其他来源的无关断言保持不变。
- 200 行看板分页的 SQL prepare 或执行次数有固定上限，返回数据与旧实现一致。
- 重复读取 `queueStats` 不产生写操作，也不会调用关系图重建。

## P2：可维护性、依赖安全和质量信号

1. 按职责边界拆分 `server.ts`、看板 data/page 生成、extraction registry 和 pipeline 编排：
   HTTP 校验与鉴权、搜索与问答、看板查询 DTO、生命周期协调和持久化 adapter 各自独立。
2. 通过兼容测试后，把 Vitest/Vite 升级到已修复且受支持的主版本。当前审计发现 Vitest UI
   任意文件读取或执行的 critical 公告，以及 Vite/esbuild 公告。在上游依赖链提供修复前，
   `@huggingface/transformers` 只能加载本地且可信的模型及制品，并记录这一约束。
3. 使用固件数据建立离线 golden-query 语料。调整向量 baseline 或 score-ratio 阈值前，先
   测量检索 recall 和排序。遇到损坏或维度不一致的向量时显式跳过，不能静默混合。
4. 明确 taxonomy 的数据所有权：代码 seed 变化不得静默覆盖用户 override。override 单独
   存储，代码拥有的 seed 数据必须版本化。
5. 增加 lint、format、type、test CI 门禁和小型安全回归测试。确认本地
   `others/.ssh` 不是项目共享制品后，将其加入 ignore 规则。

## 交付顺序

1. 完成 P0 的网络策略、取消机制、作用域记账、服务商重试、服务端边界、安全链接渲染和
   分布式评估。每项都有独立提交及回归测试。
2. 完成 P1 的迁移、队列、关系图和运行记录，再实施查询批量化。
3. 完成 P2 的模块拆分、依赖升级、检索基准和 CI 规范。

每个增量都运行 TypeScript 测试、严格类型检查、构建及相关 Python 测试。迁移测试只使用
临时数据库。最终验证还要在远端项目容器中运行全量测试，使用临时数据库启动看板，并检查
有鉴权和无鉴权的 HTTP 行为；整个过程不调用付费服务商。

## 自审结论

- 范围已经分阶段，P0 仅包含已确认的正确性和安全问题。
- 迁移采用增量方式并保留现有数据，不允许执行破坏性重置。
- loopback 开发、遗留记录和仅本地私网抓取的兼容行为均有明确约束。
- 每个异步、外部或并发行为都有面向失败场景的测试。
- P2 的依赖治理不会在缺少上游正式修复时宣称漏洞已解决。
