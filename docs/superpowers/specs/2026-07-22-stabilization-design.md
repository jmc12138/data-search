# Data Search 分阶段稳定化设计

> **状态：已被替代。** 用户已选择整体重构方案 B。当前有效设计见
> [`docs/2026-07-22-full-refactor-design.md`](../../2026-07-22-full-refactor-design.md)。
> 本文档仅保留为审计过程记录，不再作为实施依据。

## 状态

已确认采用方案 A：分阶段稳定化。本文档是后续实现的约束依据，仅覆盖
2026-07-22 代码审计中已经确认的问题。验收不需要访问生产数据库，也不需要调用
任何付费 API。本工具由个人在可信内网使用，实施优先级以运行稳健性、状态一致性和
可恢复性为先；公网级安全加固不是当前首要验收条件。

## 目标

1. 保证抓取、抽取、搜索扩展和预算记账在并行执行及取消场景下行为正确。
2. 保证进程异常、网络波动、服务商限流和 SQLite 竞争发生后能够恢复，不丢任务、不重复
   计费，也不在资源已关闭后继续写入。
3. 使用能够表达所有权、租约和重试状态的数据结构，替换现有队列及关系图中表达能力
   不足的结构，同时保证迁移安全。
4. 移除已确认的数据库热路径问题，并为每个修复建立防回归测试。

## 非目标

- 不从头重写爬虫、看板或数据库。
- 不改变现有实体 ID、URL 哈希、抽取记录或用户人工调整过的分类体系数据。
- 自动化测试不调用付费服务商。
- 当前阶段不以公网部署所需的强制鉴权、复杂访问控制或完整安全基线作为验收门槛。

## 兼容性约束

- 现有 SQLite 文件通过增量、幂等迁移原地升级。SQLite 允许时，每个迁移都在事务中
  执行，并在 schema 迁移表中记录完成状态。迁移代码必须使用旧 schema 固件副本测试，
  且重复执行不会产生副作用。
- 保持个人内网工具的现有启动方式：监听非 loopback 时不强制配置 `ADMIN_TOKEN`。
  `ADMIN_TOKEN` 继续作为可选能力，后续需要跨信任边界部署时再启用。
- 已完成的队列记录和现有 `llm_spend` 记录继续可读。待处理任务不得丢失；遗留且租约
  已过期的 `fetching` 任务恢复为可重试状态，而不是直接丢弃。
- 保留抓取内网地址的能力，不默认封禁私网、loopback 或 link-local 地址。URL scheme、
  重定向次数、响应体积、渲染尺寸和超时仍必须有上限，以保证程序不会失控。
- 每个生命周期所有者都必须在 `finally` 中关闭数据库并释放 usage 作用域。

## 已考虑的方案

### 方案 A：分阶段稳定化（已选择）

先修复运行正确性和生命周期，再迁移队列及关系图结构，最后处理性能、模块拆分和检索质量。
安全加固只保留低成本基础项，并放在稳健性工作之后。每项
改动都有范围明确的回归测试，并能够独立提交。

### 方案 B：一次性重写流水线

用一个通用任务引擎替换全部四条流水线，并在一次迁移中重新设计数据库。单看最终结构会
更整齐，但会同时影响现有断点续跑、真实数据库兼容和故障恢复，风险过高。

### 方案 C：只补测试和局部修补

实施速度快，但会保留全局预算 sink、非原子队列和隐式全量关系图重建等根因，无法满足
本次全面审计目标。

## P0-A：运行正确性、成本和生命周期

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
次数上限、支持 abort 的指数退避策略。P0-B 中的持久化队列状态应随服务商修复一起引入，
使可重试失败回到计划任务，而不是被静默丢弃。

验收测试：

- 仅配置 Tavily 时会启动搜索扩展；所选服务商缺少凭证时，在修改队列前直接失败。
- 连续 429 响应会按策略等待，并在达到配置的尝试次数后终止。
- 临时搜索失败到达 `next_attempt_at` 后能够再次领取。

### 4. 抓取输入和渲染资源限制

种子、搜索结果、外链和重定向来自外部数据，可能包含无效 scheme、重定向循环、无限流式
响应或故意拉长的页面。静态抓取虽然限制了响应字节数，但重定向链、渲染后的 DOM 和全页
截图仍可能消耗过多时间或内存。

在所有入口统一执行 `CrawlUrlPolicy`，只接受抓取器支持的 `http` 和 `https`，但保持私网
地址可用。限制重定向次数，并在每次跳转后重新校验 scheme。Playwright 对导航和子资源设置
请求数量、总传输字节及总时间上限。新增渲染 HTML 字节、页面或全页图像尺寸及截图字节
上限；超限时使用稳定的 skip reason，不保存过大原始 HTML 或截图。更严格的私网地址隔离
作为 P2 可选安全模式，不阻塞当前内网使用方式。

验收测试：

- URL 策略拒绝非 HTTP(S) URL，并允许普通公网及内网 HTTP(S) URL。
- 重定向循环或超过跳数上限时稳定终止，不遗留活动请求。
- candidate 或 frontier 入库前拒绝无效 scheme。
- 渲染超过请求数、传输字节、时间、截图或 HTML 限制后能够释放 context，且不保存超限产物。

### 5. 服务端输入、并发和缓存边界

服务端的 chat、搜索、导出和 snapshot 参数缺少完整边界；snapshot cache 的 key 可随参数
无限增长，也没有统一限制同时进行的 LLM、向量检索或 gzip 工作。即使只在内网使用，这些
问题也会因误操作、前端重复请求或异常数据导致内存、CPU 或费用失控。

增加有界的全局及按功能请求并发上限。限制 query、消息、历史轮次、分页大小、snapshot
recent 以及缓存条目数量，并对断开的客户端传播 abort。缓存使用 TTL+LRU，而不是无界 Map。
抽取可测试的 `safeHttpHref` 工具，防止异常 URL 破坏页面交互。错误在服务端保留完整诊断，
客户端收到稳定错误码，便于调用方决定是否重试。`ADMIN_TOKEN` 保持可选，不作为当前 P0
启动条件。

验收测试：

- 达到功能并发上限时返回 429，且不得启动新的 LLM 或后台任务。
- 客户端断开后，可取消的检索或 LLM 请求会收到 abort，不继续占用并发名额。
- 异常 URL 不会破坏页面交互，普通 HTTP(S) 链接保持可用。
- 超长 chat、history 或 query 在检索及服务商调用前被拒绝。
- snapshot cache 超过容量后按 LRU 淘汰，任意参数不能造成无界增长。

### 6. 分布式训练评估

`training/evaluation.py` 目前只收集当前进程的预测和目标。在多进程训练中，checkpoint
选择实际只依据一个 shard 的指标。

评估函数接收 accelerator 或最小 gather 回调，在计算汇总指标前使用
`gather_for_metrics` 收集 logits 和 target tensor。单设备 `evaluate_run` 的行为保持
不变。

验收测试：

- 模拟两个 rank 的 gather 后，本地不完整结果会变成预期的全局指标。
- 现有单设备指标测试保持通过。

## P0-B：持久化状态和数据库热路径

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

P0-B 验收测试：

- 两个数据库连接不能领取同一个队列任务；死亡 worker 的租约只恢复一次，并保留尝试历史。
- 旧 schema 固件迁移后，queue、spend、edge 和 run 数据均不丢失。
- 修改实例所属实体或领域后，旧图关系被移除，而其他来源的无关断言保持不变。
- 200 行看板分页的 SQL prepare 或执行次数有固定上限，返回数据与旧实现一致。
- 重复读取 `queueStats` 不产生写操作，也不会调用关系图重建。

## P1：性能、可维护性和质量信号

1. 按职责边界拆分 `server.ts`、看板 data/page 生成、extraction registry 和 pipeline 编排：
   HTTP 输入边界、搜索与问答、看板查询 DTO、生命周期协调和持久化 adapter 各自独立。
2. 通过兼容测试后，把 Vitest/Vite 升级到已修复且受支持的主版本。当前审计发现 Vitest UI
   任意文件读取或执行的 critical 公告，以及 Vite/esbuild 公告。在上游依赖链提供修复前，
   `@huggingface/transformers` 只能加载本地且可信的模型及制品，并记录这一约束。
3. 使用固件数据建立离线 golden-query 语料。调整向量 baseline 或 score-ratio 阈值前，先
   测量检索 recall 和排序。遇到损坏或维度不一致的向量时显式跳过，不能静默混合。
4. 明确 taxonomy 的数据所有权：代码 seed 变化不得静默覆盖用户 override。override 单独
   存储，代码拥有的 seed 数据必须版本化。
5. 增加 lint、format、type、test CI 门禁和小型稳健性回归测试。确认本地
   `others/.ssh` 不是项目共享制品后，将其加入 ignore 规则。

## P2：可选安全加固

以下项目不阻塞个人内网部署的稳定化验收，仅在工具需要跨越当前信任边界时实施：

1. 非 loopback 监听时强制 `ADMIN_TOKEN`，Bearer token 使用 constant-time 比较，并对
   高成本端点增加按客户端 token bucket。
2. 为抓取增加 `public-only` 网络模式，阻止私网、loopback、link-local 和云元数据网段；
   默认模式继续允许内网目标。
3. 增加 CSP、安全响应头和更严格的 LLM 不可信上下文隔离。
4. 在有上游修复时处理 `@huggingface/transformers` 依赖链漏洞；开发工具 Vitest/Vite 的
   已知漏洞仍可随 P1 依赖升级修复。

## 交付顺序

1. 完成 P0-A 的取消机制、作用域记账、服务商重试、抓取资源限制、服务端并发边界和
   分布式评估。
2. 完成 P0-B 的租约队列、schema 阶段、关系图一致性和运行记录，再实施查询批量化。
3. 完成 P1 的模块拆分、依赖升级、检索基准和 CI 规范。
4. P2 安全加固按实际部署边界选择实施，不阻塞前三阶段交付。

每个增量都运行 TypeScript 测试、严格类型检查、构建及相关 Python 测试。迁移测试只使用
临时数据库。最终验证还要在远端项目容器中运行全量测试，使用临时数据库启动看板，并检查
并发上限、取消、超时、重试和恢复行为；整个过程不调用付费服务商。

## 自审结论

- 范围已经分阶段，P0 只包含已确认的运行正确性、状态一致性和资源稳健性问题。
- 迁移采用增量方式并保留现有数据，不允许执行破坏性重置。
- 内网启动方式、遗留记录和私网抓取的兼容行为均有明确约束。
- 每个异步、外部或并发行为都有面向失败场景的测试。
- 安全加固已明确降为 P2 可选项，不会挤占当前稳定化工作的优先级。
