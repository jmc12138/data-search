# Data Search 整体重构主实施计划

> **供执行代理使用：** 必须按任务顺序和 TDD 执行。默认使用 `executing-plans` 在当前会话
> 分批实施；只有用户明确要求代理并行时，才使用 `subagent-driven-development`。每完成一个
> 任务都要更新本计划中的 checkbox、运行验证并创建原子提交。

**目标：** 在开发期间保留 A 作为可运行基准，在同一仓库的 `next/` 中建立可扩展的通用资源接入
平台；A/B 功能和数据验证一致后一次切换，最终删除 A 的工作区代码。

**架构：** B 使用模块化单体、SQLite、统一任务引擎和
`Source -> Resource -> Artifact -> Document -> Facts` 模型。A 与 B 不互相导入实现、不写同一
数据库；通过 contract、录制响应、数据库快照和 parity 工具证明等价。

**技术栈：** Node.js 22、TypeScript、Vitest、Zod、better-sqlite3、Undici、Playwright、
Transformers.js、Python、PyTorch、Accelerate、SQLite WAL。

**设计依据：** [`docs/2026-07-22-full-refactor-design.md`](../../2026-07-22-full-refactor-design.md)

---

## 1. 执行约束

### 1.1 目录和运行环境

- 远端唯一开发工作区为 `/data/huanghao/datasearch/data-search`，由现有 `datasearch-dev` 挂载到
  `/app`；本地 `C:\code\data-search` 用于文档审阅和同步。
- A 保留在 `src/` 和 `test/`，B 新建在 `next/src/` 和 `next/test/`；开发期不创建额外 worktree、
  Docker 容器或 `node_modules` volume。
- A/B 共用现有 Node、Python、`package-lock.json` 和 `node_modules`。B 首版优先使用已有依赖；任何共享
  依赖变更必须同时通过 A/B 全量门禁。
- B 使用独立 `tsconfig`、Vitest config、`:next` scripts 和 `dist-next/`，不得改变 A 的默认入口或
  `dist/` 产物。
- A/B 使用不同数据库：A 保持当前配置，B 默认写 `data/next/`；对照只使用 `data/parity/` 中的副本。
- 只有 B 确实需要与 A 不兼容的原生依赖版本时，才另行设计固定镜像；不能提前为假设性冲突配置环境。
- 原“固定开发依赖镜像 Phase 0.0”不再执行；其必要信息缩减为 Task 0.1 的共用环境指纹。
- 不提交 `others/.ssh`、`ssh`、`.env`、数据库、录制的密钥或真实私密数据。

### 1.2 开发纪律

- 每个行为修改先写失败测试，再做最小实现。
- 单任务尽量不超过 5 个文件；超出时必须继续拆分。
- 每 2 至 4 个任务执行一次 checkpoint：全量测试、typecheck、build 和 diff review。
- B 不能导入 `src/`；共享内容只能来自 `contracts/`。
- A/B 开发期禁止写同一个数据库。数据库对照只使用 SQLite online backup 生成的快照。
- 自动化测试不调用付费 API。
- 最终删除 A 必须单独获得用户批准，不能因为前置测试通过自动执行。

### 1.3 通用验证命令

```powershell
# A，始终在远端现有容器执行
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm test'
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npx tsc --noEmit'
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm run build'

# B，阶段 1 建立后在同一容器执行
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm run test:next'
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm run typecheck:next'
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm run build:next'

# A/B 对照，阶段 7 建立后可用
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm run parity'
```

远端验证：

```powershell
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm test'

ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev python3 -m unittest discover -s training -p "test_*.py" -v'
```

## 2. 目标文件结构

```text
contracts/
  label-contract.json
  next/
    task-payloads/
    resources/
    http/
    cli/
  parity/
    features.json
    cli-cases.json
    http-cases.json
    provider-fixtures/

next/
  src/
    domain/
      ids.ts
      errors.ts
      money.ts
      resources.ts
      work.ts
      relations.ts
    application/
      ports/
      tasks/
      registry.ts
      modules.ts
    runtime/
      scheduler.ts
      run-scope.ts
      resource-pools.ts
      retry-policy.ts
      recovery.ts
    infrastructure/
      sqlite/
        connection.ts
        migrator.ts
        repositories/
        migrations/
      providers/
      web/
      search/
      files/
    modules/
      web/
      pdf/
      classification/
      extraction/
      discovery/
      enrichment/
      indexing/
      test-source/
    interfaces/
      cli/
      http/
      dashboard/
  test/
    unit/
    integration/
    failure/
    contract/
    e2e/

tools/parity/
  backup-db.ts
  db-manifest.ts
  compare-db.ts
  compare-http.ts
  replay.ts
  report.ts
```

## 3. 依赖图

```text
阶段 0：冻结 A
  |
  v
阶段 1：B contract + domain + registry
  |
  v
阶段 2：SQLite migration + repository
  |
  v
阶段 3：runtime + scheduler + failure recovery
  |
  v
阶段 4：web/PDF/分类/抽取/发现/索引模块
  |
  v
阶段 5：CLI/HTTP/Dashboard/训练接口
  |
  v
阶段 6：A/B parity + 性能 + 迁移演练
  |
  v
阶段 7：用户批准 -> 切换 -> 观察 -> 删除 A
```

阶段 0 至 3 必须顺序执行。阶段 4 内部模块可在 contract 固定后并行，但默认仍按依赖顺序执行。
阶段 5 的 Dashboard 与训练接口可以并行。阶段 7 永远不能与其他阶段并行。

## 4. 阶段 0：冻结 A 基线

详细步骤见
[`2026-07-22-refactor-phase-0-baseline.md`](2026-07-22-refactor-phase-0-baseline.md)。

### Task 0.1：确认共用容器和目录隔离基线

**产物：** 现有 `datasearch-dev:/app` 的环境指纹、A 基线结果、A/B 目录与数据库隔离规则。

**验收：** A 的 303 项 TypeScript 测试、typecheck、build 和 24 项 Python 测试通过；没有额外 B 容器、
volume 或 worktree；后续 B 只写 `next/`、`dist-next/`、`data/next/` 和 `data/parity/`。

**依赖：** 无。

### Task 0.2：建立功能与接口矩阵

**文件：**

- Create: `contracts/parity/features.json`
- Create: `tools/parity/feature-matrix.ts`
- Test: `test/parity-feature-matrix.test.ts`
- Modify: `package.json`

**验收：** 当前所有 CLI、HTTP、Dashboard、训练和后台任务都具有唯一 feature ID、入口、输入、
输出、副作用和验证证据字段；重复或缺字段会使测试失败。

**依赖：** Task 0.1。

### Task 0.3：固化 CLI 与 HTTP contract

**文件：**

- Create: `contracts/parity/cli-cases.json`
- Create: `contracts/parity/http-cases.json`
- Create: `test/parity-cli-contract.test.ts`
- Create: `test/parity-http-contract.test.ts`

**验收：** 命令参数、默认值、exit code、HTTP method/path/status/JSON/SSE 结构有自动测试；测试使用
临时数据库和 fake provider，不产生付费调用。

**依赖：** Task 0.2。

### Task 0.4：建立一致性数据库快照和 manifest

**文件：**

- Create: `tools/parity/backup-db.ts`
- Create: `tools/parity/db-manifest.ts`
- Test: `test/parity-db-snapshot.test.ts`
- Modify: `package.json`

**验收：** WAL 活动时仍可通过 online backup 得到一致副本；manifest 包含 schema hash、表计数、
规范化内容 hash，且不会读取 `.env` 或修改源数据库。

**依赖：** Task 0.2。

### Task 0.5：建立外部响应 replay 固件

**文件：**

- Create: `contracts/parity/provider-fixtures/manifest.json`
- Create: `tools/parity/replay.ts`
- Test: `test/parity-provider-replay.test.ts`
- Modify: `.gitignore`

**验收：** HTTP、LLM、Search、GitHub、Qwen 的成功、429、5xx、timeout、malformed JSON 固件都有
请求签名和脱敏校验；任何疑似密钥会使测试失败。

**依赖：** Task 0.2。

### Task 0.6：生成可审计的 A 基线报告

**文件：**

- Create: `tools/parity/baseline.ts`
- Test: `test/parity-baseline.test.ts`
- Modify: `package.json`

**验收：** 在远端执行一条命令，生成包含 commit、Node/Python/SQLite 版本、功能矩阵 hash、contract
hash、数据库 manifest hash 以及每项验证 exit code/耗时的报告；任一门禁失败则命令非零退出，报告写到
不提交的 `data/parity/`。

**依赖：** Tasks 0.3 至 0.5。

### Checkpoint 0：A 基线可执行

- [x] 功能矩阵没有未登记入口。
- [x] CLI/HTTP contract tests 通过。
- [x] 数据库 online backup 和 manifest 可重复生成。
- [x] provider replay 不访问网络且不包含密钥。
- [x] 基线报告绑定当前 commit 和全部 contract hash。
- [x] `npm test`、`npx tsc --noEmit`、`npm run build` 通过。

## 5. 阶段 1：B contract、domain 和扩展注册

**状态：** completed（2026-07-23）。远端 `datasearch-dev` 中 22 项 B 测试、独立 typecheck/build、
import boundary 与 test-source extension contract 全部通过；A 的 379 项 TypeScript 测试、typecheck、
build 和 24 项 Python 测试保持通过。

### Task 1.1：建立 B 独立构建和测试工程

**文件：**

- Create: `next/tsconfig.json`
- Create: `next/vitest.config.ts`
- Create: `next/test/smoke.test.ts`
- Modify: `package.json`
- Modify: `.gitignore`

**验收：** `test:next`、`typecheck:next`、`build:next` 可独立运行；B 不编译 A 的 `src/`，输出只进入
已忽略的 `dist-next/`，A 的 `dist/` 和默认 scripts 不变。

**依赖：** Checkpoint 0。

### Task 1.2：加入架构依赖门禁

**文件：**

- Create: `next/test/contract/import-boundaries.test.ts`
- Create: `next/src/architecture.ts`
- Modify: `next/tsconfig.json`

**验收：** B 任意文件导入 `src/`、domain 导入 application/infrastructure、application 导入具体
adapter 时测试失败。

**依赖：** Task 1.1。

### Task 1.3：定义 ID、时间、金额和结构化错误

**文件：**

- Create: `next/src/domain/ids.ts`
- Create: `next/src/domain/money.ts`
- Create: `next/src/domain/errors.ts`
- Test: `next/test/unit/domain-primitives.test.ts`

**验收：** ID 类型不可混用；金额使用整数微美元或明确精度；错误包含稳定 code、retryable 和 cause；
JSON 序列化不泄漏 stack。

**依赖：** Task 1.1。

### Task 1.4：定义通用资源模型

**文件：**

- Create: `next/src/domain/resources.ts`
- Create: `contracts/next/resources/resource-v1.schema.json`
- Test: `next/test/unit/resources.test.ts`

**验收：** Resource、Artifact、Document、FactBatch 类型和 schema 一致；URL、file、repository 和
API endpoint 可使用不同 canonical key；Artifact 不可变。

**依赖：** Task 1.3。

### Task 1.5：定义任务状态机和 payload envelope

**文件：**

- Create: `next/src/domain/work.ts`
- Create: `contracts/next/task-payloads/envelope-v1.schema.json`
- Test: `next/test/unit/work-state-machine.test.ts`

**验收：** 只允许设计中的状态转换；非法 owner、过期 lease、重复完成和 cancelled 重试全部失败；
payload 带 schema version。

**依赖：** Task 1.3。

### Task 1.6：实现 TaskRegistry 和模块冲突校验

**文件：**

- Create: `next/src/application/registry.ts`
- Create: `next/src/application/modules.ts`
- Test: `next/test/unit/task-registry.test.ts`

**验收：** task kind、migration version、capability 冲突在启动时失败；registry 冻结后不可修改；
handler 输入和输出经 Zod 校验。

**依赖：** Tasks 1.4、1.5。

### Task 1.7：用 test-source 证明扩展边界

**文件：**

- Create: `next/src/modules/test-source/index.ts`
- Create: `next/src/modules/test-source/tasks.ts`
- Test: `next/test/contract/extension-module.test.ts`

**验收：** 测试模块可以完成 Source -> Resource -> Artifact -> Document，并创建后续工作；实现不修改
scheduler、repository 或通用 domain 类型。

**依赖：** Task 1.6。

### Checkpoint 1：B 骨架与扩展契约

- [x] B 构建、typecheck 和 22 项测试通过。
- [x] import boundary 测试有效。
- [x] domain 类型和 JSON Schema 一致，两个 JSON Schema 均通过 Draft 2020-12 校验。
- [x] test-source 模块完成 Resource -> Artifact -> Document 并创建下游工作，未修改 runtime。
- [x] A 的 379 项 TypeScript 测试、typecheck、build 和 24 项 Python 测试仍通过。

## 6. 阶段 2：SQLite 数据层

**状态：** completed（2026-07-23）。远端 `datasearch-dev` 中 49 项 B 测试、独立 typecheck/build、
多连接 claim、事务故障回滚、WAL online backup、只读 Legacy 迁移和 A/B 数据映射对照全部通过；
A 的 379 项 TypeScript 测试和 build 保持通过。

### Task 2.1：连接配置和 versioned migrator

**文件：**

- Create: `next/src/infrastructure/sqlite/connection.ts`
- Create: `next/src/infrastructure/sqlite/migrator.ts`
- Create: `next/src/infrastructure/sqlite/migrations/0001_core.sql`
- Test: `next/test/integration/migrator.test.ts`

**验收：** 迁移有 checksum、事务和版本记录；重复运行无变化；read-only 连接不执行 DDL。

**依赖：** Checkpoint 1。

### Task 2.2：实现 run、work 和 attempt repository

**文件：**

- Create: `next/src/application/ports/work-repository.ts`
- Create: `next/src/infrastructure/sqlite/repositories/work-repository.ts`
- Test: `next/test/integration/work-repository.test.ts`

**验收：** 两个连接不能领取同一任务；owner 校验、租约续期、retry_wait、terminal state 和 attempt
历史全部在事务中保持一致。

**依赖：** Task 2.1。

### Task 2.3：原子完成任务并创建下游工作

**文件：**

- Create: `next/src/application/ports/unit-of-work.ts`
- Create: `next/src/infrastructure/sqlite/unit-of-work.ts`
- Test: `next/test/integration/work-completion.test.ts`

**验收：** 结果写入、当前任务完成和下游任务创建同事务提交；在每个故障注入点回滚后均可重试，
不产生孤儿结果或丢失下游任务。

**依赖：** Task 2.2。

### Task 2.4：实现 usage 和预算 repository

**文件：**

- Create: `next/src/application/ports/usage-repository.ts`
- Create: `next/src/infrastructure/sqlite/repositories/usage-repository.ts`
- Test: `next/test/integration/usage-repository.test.ts`

**验收：** usage event 不可变；provider request ID 去重；预算按 run 聚合；重试响应不会重复计费。

**依赖：** Task 2.1。

### Task 2.5：实现 Resource、Artifact 和 Document repository

**文件：**

- Create: `next/src/application/ports/resource-repository.ts`
- Create: `next/src/infrastructure/sqlite/repositories/resource-repository.ts`
- Test: `next/test/integration/resource-repository.test.ts`

**验收：** canonical resource 去重；Artifact 按内容 hash 不可变；同一 Artifact 可以按 parser version
产生多个 Document；大文本只保存 storage ref。

**依赖：** Task 2.1。

### Task 2.6：实现关系断言和投影

**文件：**

- Create: `next/src/domain/relations.ts`
- Create: `next/src/infrastructure/sqlite/repositories/relation-repository.ts`
- Test: `next/test/integration/relation-projection.test.ts`

**验收：** producer 只替换自身 assertions；其他 source 不受影响；投影可重复重建且结果一致。

**依赖：** Task 2.1。

### Task 2.7：A-to-B 数据迁移和 online backup

**文件：**

- Create: `next/src/infrastructure/sqlite/legacy-migrator.ts`
- Create: `tools/parity/compare-db.ts`
- Test: `next/test/integration/legacy-migration.test.ts`

**验收：** 使用 A fixture database 和 WAL backup 迁移；核心表计数、ID、URL、label、entity、instance
和 relation 有显式映射；源数据库保持只读且迁移可重复。

**依赖：** Tasks 2.2 至 2.6。

### Checkpoint 2：数据层可恢复

- [x] migrations、repositories 和 legacy migration 测试通过。
- [x] 多连接 claim 与事务故障测试通过。
- [x] A fixture database 迁移报告无未解释丢失。
- [x] B/A 全量测试和构建均通过。

## 7. 阶段 3：统一 runtime

**状态：** completed（2026-07-23）。Task 3.1 至 Task 3.6 和 Checkpoint 3 已完成，进入阶段 4。

### Task 3.1：重试策略和错误分类

**文件：**

- Create: `next/src/runtime/retry-policy.ts`
- Create: `next/src/runtime/error-classifier.ts`
- Test: `next/test/unit/retry-policy.test.ts`

**验收：** 429、5xx、timeout、SQLite busy 和 malformed provider response 具有明确 retryability、
指数退避、jitter 和最大尝试次数；测试使用 deterministic clock。

**依赖：** Checkpoint 2。

### Task 3.2：资源池和背压

**文件：**

- Create: `next/src/runtime/resource-pools.ts`
- Create: `next/src/runtime/backpressure.ts`
- Test: `next/test/unit/resource-pools.test.ts`

**验收：** 每类资源独立并发；下游高水位暂停上游 claim；一个资源池耗尽不会阻塞其他池。

**依赖：** Task 3.1。

### Task 3.3：RunScope 和结构化关闭

**文件：**

- Create: `next/src/runtime/run-scope.ts`
- Create: `next/src/runtime/disposable.ts`
- Test: `next/test/failure/run-scope.test.ts`

**验收：** 关闭顺序为停止领取、abort、等待、flush、dispose；重复关闭安全；子任务结束前数据库和
browser 不会关闭。

**依赖：** Task 3.2。

### Task 3.4：Scheduler 和 handler 执行

**状态：** completed（2026-07-23）。远端 `datasearch-dev` 中 scheduler 集成测试、B 全量
73 项测试、typecheck 和 build 通过；覆盖 registry 驱动 handler、资源池、payload/version
校验、原子下游 work、503 retry_wait/release 和非重试错误。

**文件：**

- Create: `next/src/runtime/scheduler.ts`
- Create: `next/src/runtime/task-executor.ts`
- Test: `next/test/integration/scheduler.test.ts`

**验收：** registry 驱动执行，不存在 task-kind switch；claim、payload validation、资源池、handler、
原子完成和 retry 连成闭环。

**依赖：** Tasks 2.3、3.3。

### Task 3.5：租约续期和过期恢复

**状态：** completed（2026-07-23）。远端 `datasearch-dev` 中 B 全量 76 项测试、typecheck
和 build 通过；覆盖主动续租、heartbeat、过期 sweep 单次恢复、旧 owner 延迟完成拒绝。

**文件：**

- Create: `next/src/runtime/recovery.ts`
- Modify: `next/src/runtime/scheduler.ts`
- Test: `next/test/failure/lease-recovery.test.ts`

**验收：** 活动任务续租；模拟 worker 崩溃后只恢复一次；旧 owner 的延迟完成被拒绝。

**依赖：** Task 3.4。

### Task 3.6：预算停止和 usage 集成

**状态：** completed（2026-07-23）。远端 `datasearch-dev` 中 B 全量 77 项测试、typecheck
和 build 通过；usage recorder 在 handler 后幂等 flush，预算在同一 `sqlite-write` 租约内读取，
达到预算后仅过滤 `llm-paid`/`search-paid`，非付费收尾和其他 run 不受影响。

**文件：**

- Create: `next/src/runtime/budget.ts`
- Modify: `next/src/runtime/task-executor.ts`
- Test: `next/test/failure/budget-stop.test.ts`

**验收：** usage 写入后预算立即可见；达预算后停止领取付费任务但允许必要收尾；不同 run 不串账。

**依赖：** Tasks 2.4、3.4。

### Checkpoint 3：任务引擎稳健性

- [x] scheduler 状态转换和资源池测试通过。
- [x] crash、timeout、lease expiry、429、5xx、busy 和 shutdown 故障测试通过。
- [x] 没有 busy loop、延迟写库或关闭后资源访问。
- [x] test-source 在真实 scheduler 和 SQLite repository 上完成全链路。

## 8. 阶段 4：迁移现有业务模块

**状态：** in_progress（2026-07-23）。Checkpoint 3 已通过，Task 4.1 至 Task 4.4 已完成，继续实现分类模块。

### Task 4.1：种子、搜索结果和外链 SourceAdapter

**状态：** completed（2026-07-23）。远端 source adapter 测试通过；seed/search/related/outlink
统一 canonical URL 和稳定 Resource ID，`SqliteResourceRepository` 幂等合并并保留全部 provenance。

**文件：** `next/src/modules/web/source.ts`、`next/src/modules/discovery/search-source.ts`、对应 tests。

**验收：** 现有 seed、search、related/outlink 来源生成同等 canonical Resource；重复来源合并但保留
provenance。

**依赖：** Checkpoint 3。

### Task 4.2：静态 HTTP FetchAdapter 和 artifact store

**状态：** completed（2026-07-23）。远端验证通过：redirect、整体 timeout（含流式 body）、byte cap、charset、HTTP 错误的
Retry-After、可注入 dispatcher，以及取消感知的 hash artifact 原子写入均有测试覆盖；B 的 23 个测试文件、85 个测试、
`typecheck:next` 和 `build:next` 全部通过。

**文件：** `next/src/modules/web/http-fetch.ts`、`next/src/infrastructure/files/artifact-store.ts`、对应 tests。

**验收：** redirect、timeout、byte cap、charset、proxy 和 retry 与 contract 一致；取消后无延迟写入。

**依赖：** Task 4.1。

### Task 4.3：Playwright FetchAdapter

**状态：** completed（2026-07-23）。远端 27 个 B 测试文件、93 个测试、`typecheck:next` 和 `build:next` 全部通过；
真实 Chromium smoke 已验证 JavaScript 渲染 DOM 和受限截图。browser pool 对 context 并发与队列设硬上限，timeout、abort、
关闭期间启动竞态和截图失败路径均保证单次释放，静态抓取仅按显式策略降级。

**文件：** `next/src/modules/web/browser-fetch.ts`、`next/src/infrastructure/web/browser-pool.ts`、对应 tests。

**验收：** context 必然释放；请求、时间、DOM、截图尺寸受限；静态正文失败时可按策略降级。

**依赖：** Task 4.2。

### Task 4.4：HTML 与 PDF DocumentParser

**状态：** completed（2026-07-23）。远端 28 个 B 测试文件、96 个测试、`typecheck:next` 和 `build:next` 全部通过，
A 的 9 个 HTML 提取特征测试保持通过。parser 先校验 Artifact 长度与 SHA-256；HTML 保留标题优先级、Readability/短页兜底、
链接规范化和 charset；PDF fixture 验证文本与页数，并限制输入、页数和输出文本。parser version 参与稳定 Document ID，升级后可重建并存。

**文件：** `next/src/modules/web/html-parser.ts`、`next/src/modules/pdf/pdf-parser.ts`、对应 tests。

**验收：** A 的标题、正文、链接和 PDF fixture 达到 parity；parser version 变化可重建 Document。

**依赖：** Task 4.2。

### Task 4.5：分类模块

**文件：** `next/src/modules/classification/tasks.ts`、`next/src/infrastructure/providers/qwen.ts`、对应 tests。

**验收：** Qwen、GLM、DeepSeek label contract 一致；nullable head 和 provider fallback 保持行为；超时可取消。

**依赖：** Task 4.4。

### Task 4.6：事实抽取和 registry 模块

**文件：** `next/src/modules/extraction/tasks.ts`、`next/src/modules/extraction/fact-writer.ts`、对应 tests。

**验收：** 软件、协议、资产、聚合站、领域和关系 fixture 与 A 规范化结果一致；写事实和下游任务原子提交。

**依赖：** Task 4.5。

### Task 4.7：关键词、SearchProvider 和候选评分

**文件：** `next/src/modules/discovery/tasks.ts`、`next/src/infrastructure/providers/search.ts`、对应 tests。

**验收：** Serper/Tavily 选择正确；429 有界退避；关键词和 candidate 使用 work item，不再有独立 watch 表状态机。

**依赖：** Task 4.6。

### Task 4.8：富集、摘要和索引模块

**文件：** `next/src/modules/enrichment/`、`next/src/modules/indexing/`、对应 tests。

**验收：** GitHub、协议、聚合站、领域摘要和 FTS/vector index 的 contract/parity 通过；索引任务幂等。

**依赖：** Tasks 4.6、4.7。

### Checkpoint 4：B 离线闭环

- [ ] 固定 seed 和 replay fixture 可完成完整离线 pipeline。
- [ ] Resource -> Artifact -> Document -> Facts -> Index 全部可追踪到 work attempts。
- [ ] 连续三次 replay 规范化结果一致。
- [ ] 第一版没有实现 API/RSS/Git 实际 adapter，但 extension contract 继续通过。

## 9. 阶段 5：外部接口和训练

### Task 5.1：显式配置对象和启动装配

**文件：** `next/src/application/config.ts`、`next/src/application/bootstrap.ts`、对应 tests。

**验收：** adapter 不读取全局 settings；配置可针对单次 run 覆盖并记录 snapshot；无效组合启动前失败。

### Task 5.2：CLI compatibility adapter

**文件：** `next/src/interfaces/cli/`、`next/test/contract/cli.test.ts`。

**验收：** 所有 A 命令、参数、默认值、exit code 和文件副作用通过 CLI contract；新增内部命令使用 `:next` script 暂存。

### Task 5.3：HTTP router 和统一输入/错误边界

**文件：** `next/src/interfaces/http/router.ts`、`validation.ts`、`errors.ts`、对应 tests。

**验收：** 路由 contract、body/query 限制、并发上限、disconnect abort 和稳定错误格式通过。

### Task 5.4：Search read model 和 OpenAI chat

**文件：** `next/src/infrastructure/search/`、`next/src/interfaces/http/search-routes.ts`、对应 tests。

**验收：** FTS/vector/graph 检索、SSE、`/v1/models`、`/v1/chat/completions` 和导出满足 parity 门槛。

### Task 5.5：Dashboard 查询和静态客户端

**文件：** `next/src/interfaces/dashboard/`、`next/test/e2e/dashboard.test.ts`。

**验收：** 概览、筛选、分页、详情、搜索、导出、索引和富集工作流通过浏览器测试；200 行分页无 N+1。

### Task 5.6：Python contract 和分布式评估

**文件：** `contracts/next/training/`、`training/evaluation.py`、`training/train.py`、`training/test_training.py`。

**验收：** TypeScript/Python schema 一致；`gather_for_metrics` 覆盖多进程指标；远端 24 项现有测试及新增测试通过。

### Checkpoint 5：外部功能齐全

- [ ] CLI 和 HTTP contract 全部通过。
- [ ] Dashboard 桌面和移动浏览器工作流通过，无重叠和控制台错误。
- [ ] Python/TypeScript contract 和远端训练测试通过。
- [ ] A 仍可独立运行。

## 10. 阶段 6：A/B 对照、性能和迁移演练

### Task 6.1：精确与规范化 comparator

**文件：** `tools/parity/compare-db.ts`、`compare-http.ts`、`normalizers.ts`、对应 tests。

**验收：** exact、normalized、bounded 三类差异分别处理；任何 allowlist 差异都有 feature ID 和理由。

### Task 6.2：完整 replay runner 和报告

**文件：** `tools/parity/run.ts`、`report.ts`、`contracts/parity/allowlist.json`、对应 tests。

**验收：** 一条命令生成 CLI、HTTP、DB、search、training、failure 和 performance 报告；失败返回非零 exit code。

### Task 6.3：性能基准

**文件：** `tools/parity/benchmark.ts`、`contracts/parity/performance-thresholds.json`、对应 tests。

**验收：** 固定硬件和 fixture 上使用多次中位数；B 总时间不劣于 A 的 120%；无 N+1、busy loop 或无界 cache。

### Task 6.4：正式数据库副本迁移演练

**产物：** 不提交的 online backup、B migrated DB、checksum report、rollback rehearsal report。

**验收：** 不修改真实 A DB；迁移、smoke、回滚各成功一次；核心表和 contract 无未解释差异。

### Checkpoint 6：切换候选

- [ ] 所有 feature 为 equal 或有用户批准的 allowlist。
- [ ] 连续三次完整 replay 一致。
- [ ] 性能和稳健性门槛通过。
- [ ] 正式数据库副本迁移及回滚演练成功。
- [ ] 生成供用户审阅的切换报告。

## 11. 阶段 7：一次性切换和删除 A

### Task 7.1：创建切换包

**产物：** `legacy-final` tag、数据库 online backup、配置快照、lockfile、parity/performance report、回滚说明。

**验收：** 包内每项可读取且 checksum 匹配；回滚命令在副本上演练成功。

**前置条件：** 用户明确批准切换。

### Task 7.2：切换默认入口

**操作：** 停止 A，迁移正式数据库，把默认 package scripts 指向 B，执行 smoke 和关键工作流。

**验收：** 一个完整运行周期内没有 terminal queue 泄漏、费用异常、数据丢失或接口回归；失败立即恢复 A。

### Task 7.3：删除 A 并提升 B

**操作：** 删除旧 `src/` 和 A-only tests，提升 `next/src`/`next/test`，删除 `:next` scripts、临时适配层和未使用依赖。

**验收：** 仓库不存在 legacy 运行代码或 B->A imports；全量本地和远端验证通过；Git 历史与 tag 可恢复 A。

**前置条件：** Task 7.2 稳定且用户再次批准删除 A。

### Checkpoint 7：重构完成

- [ ] 仓库只保留 B。
- [ ] 本地 TypeScript 全量测试、typecheck 和 build 通过。
- [ ] 远端 TypeScript/Python 全量测试通过。
- [ ] Dashboard 浏览器验证通过。
- [ ] 正式数据库核对通过。
- [ ] 提交已推送远端，本地已同步。

## 12. 任务状态追踪

| 阶段 | 状态 | 完成证据 |
|---|---|---|
| 0 A 基线 | completed | 57 项 feature、76 项 parity、online backup、PASS baseline report |
| 1 B 骨架 | completed | 22 项 B 测试、typecheck/build、boundary、domain schema、extension contract |
| 2 数据层 | completed | 49 项 B 测试、A 379 项测试、WAL 迁移、只读源、确定性 A/B 数据对照 |
| 3 Runtime | completed | Checkpoint 3 通过；78 项 B 测试、typecheck/build，recovery/budget/replay 证据 |
| 4 模块迁移 | in_progress | SourceAdapter、静态/浏览器 fetch、artifact store、HTML/PDF parser 已完成，继续分类、抽取和发现模块 |
| 5 外部接口 | pending | CLI/HTTP/Dashboard/training contracts |
| 6 A/B 验证 | pending | parity、performance、rollback reports |
| 7 切换删除 | pending | 用户批准、tag、backup、全量验证 |

状态只允许 `pending`、`in_progress`、`completed`。没有证据不得标记 completed。
