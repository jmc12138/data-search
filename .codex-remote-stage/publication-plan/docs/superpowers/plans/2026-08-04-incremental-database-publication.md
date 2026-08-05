# 统一主库增量发布实施计划

> **执行要求：** 使用 `executing-plans` 逐项实施；每一项先写失败测试，再写最小实现，通过后单独提交。生产数据操作必须先在 online backup 副本演练，禁止重启仍承载当前 Pipeline 的 `datasearch-dev` 容器。

**目标：** 将一个或多个专项 Pipeline 运行库的业务成果安全、幂等、可追溯地持续发布到统一主库，使 Web 在 10 分钟内看到新增数据，同时确保失败或空数据不能覆盖已有成功内容。

**架构：** Worker 只写独立运行库并追加 Outbox；Publisher 只读运行库、独占写统一主库，按水位在小事务中合并业务表并维护索引；Web 只读统一主库，问答 LLM 用量写入独立 runtime 账本。首次发布通过 SQLite online backup 快照全量引导，之后只消费 Outbox。

**技术栈：** TypeScript、Node.js 22、better-sqlite3、SQLite WAL、Vitest、现有 HTTP server 与 dashboard 静态前端。

**关联设计：** `docs/superpowers/specs/2026-08-04-incremental-database-publication-design.md`

---

## 实施约束

- 开发位置：从远端 `restore/original-20260722` 的 `e7b3a81` 创建独立 worktree，不直接改正在被 `/app` 挂载的工作目录。
- 运行库：容器内 `/shared-data/run-underwater3/pipeline.db`，Publisher 只能以只读连接消费。
- 统一主库：容器内 `/shared-data/budget20.db`，任何正式写入前先生成带时间戳 online backup 并做 `PRAGMA integrity_check`。
- 当前 Pipeline 未结束前不重启 `datasearch-dev`；服务拆分先用旁路进程和旁路端口验证。
- 不复制 `crawl_frontier`、`crawl_attempts`、`search_keywords`、`url_candidates`、`runtime_locks` 和 `llm_spend` 明细。
- 不在日志或 Web API 中输出真实宿主路径、凭证、环境变量或正文内容。

## Task 1：增加发布 schema 与 migration 12

**文件：**

- 修改：`src/storage/schema.sql`
- 修改：`src/storage/migrations.ts`
- 新增：`test/publication-schema.test.ts`

**步骤 1：写失败测试**

新增测试，分别验证空库和 version 11 旧库迁移后存在：

- `publication_settings`
- `publish_outbox`
- `publish_sources`
- `publish_watermarks`
- `publish_batches`
- `published_run_snapshots`
- `publish_record_map`
- `publish_entity_map`
- `published_record_history`
- `publish_conflicts`

并验证 `publish_outbox.seq` 自增、`publish_watermarks.source_id` 唯一、批次和冲突索引存在。测试不得依赖固定 migration 总数，使用 `DATABASE_MIGRATIONS.at(-1)?.version`。

**步骤 2：确认失败**

运行：

```bash
npx vitest run test/publication-schema.test.ts
```

预期：缺少 publication 表或 migration 12，测试失败。

**步骤 3：实现 schema**

在 `schema.sql` 增加上述表。关键约束为：

```sql
CREATE TABLE IF NOT EXISTS publish_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT,
  event_type TEXT NOT NULL CHECK(event_type IN ('page_bundle','entity_bundle','reference_data','run_snapshot')),
  aggregate_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_publish_outbox_seq ON publish_outbox(seq);

CREATE TABLE IF NOT EXISTS publish_watermarks (
  source_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_success_at TEXT,
  last_batch_id TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(source_id) REFERENCES publish_sources(source_id)
);
```

`publish_sources` 只保存 `display_name` 和路径 SHA-256 指纹，不保存来源真实路径。`published_record_history` 只存内容摘要；页面正文不得写入历史表。

**步骤 4：实现 migration 12**

在 `DATABASE_MIGRATIONS` 末尾增加：

```ts
{ version: 12, name: 'add-publication-ledger', up: addPublicationLedger }
```

`addPublicationLedger` 从 `schema.sql` 中执行幂等 publication DDL；对旧库不得重建业务表或扫描大表。

**步骤 5：验证并提交**

运行：

```bash
npx vitest run test/publication-schema.test.ts test/database-lifecycle.test.ts test/migration-runner.test.ts
git add src/storage/schema.sql src/storage/migrations.ts test/publication-schema.test.ts
git commit -m "feat(publication): add publication ledger schema"
```

## Task 2：建立 append-only Outbox 写入边界

**文件：**

- 新增：`src/publication/outbox.ts`
- 修改：`src/storage/schema.sql`
- 修改：`src/storage/migrations.ts`
- 修改：`src/storage/sqlite-store.ts`
- 修改：`src/pipeline.ts`
- 新增：`test/publication-outbox.test.ts`

**步骤 1：写失败测试**

覆盖：

1. 成功页面插入/更新产生 `page_bundle`；
2. `page_labels`、`page_extractions`、`page_entities` 和 `aggregators` 变化产生页面事件；
3. 实体、别名、实例、领域关联和实体摘要变化产生 `entity_bundle`；
4. `domains`、`categories`、`domain_labels` 变化产生 `reference_data`；
5. `insertLinks` 一批链接只追加一个聚合事件；
6. Pipeline 启动、成功和失败状态产生 `run_snapshot`；
7. 事件 append-only，重复聚合键保留多个递增 seq；
8. `publication_settings.outbox_enabled=0` 时不写事件。

**步骤 2：确认失败**

```bash
npx vitest run test/publication-outbox.test.ts
```

**步骤 3：实现显式事件 API**

`src/publication/outbox.ts` 导出：

```ts
export type PublishEventType = 'page_bundle' | 'entity_bundle' | 'reference_data' | 'run_snapshot';
export function enqueuePublishEvent(
  db: SqliteDatabase,
  eventType: PublishEventType,
  aggregateKey: string,
  runId?: string | null,
  createdAt?: string,
): number | null;
export function currentPipelineRunId(db: SqliteDatabase): string | null;
```

函数先检查 `publication_settings.outbox_enabled`；关闭时返回 `null`。它只写事件，不读取或写主库。

**步骤 4：增加低频触发器和聚合事件**

migration 12/schema 中以 `AFTER INSERT/UPDATE` 触发器覆盖业务表。触发器通过当前 `status='running'` 的 `pipeline_runs` 填 `run_id`。链接批量替换不得逐行触发，在 `SqliteStore.insertLinks` 的同一事务末尾调用 `enqueuePublishEvent(..., 'page_bundle', urlHash)`。

`finalizePipelineRun` 在报告快照保存后追加最终 `run_snapshot`，启动后追加初始快照。事件写入失败需记录 `[publication.outbox]` 错误但不能把成功 Pipeline 改为失败。

**步骤 5：验证并提交**

```bash
npx vitest run test/publication-outbox.test.ts test/pipeline-run-lifecycle.test.ts
git add src/publication/outbox.ts src/storage/schema.sql src/storage/migrations.ts src/storage/sqlite-store.ts src/pipeline.ts test/publication-outbox.test.ts
git commit -m "feat(publication): emit durable publication events"
```

## Task 3：实现事件读取、压缩和稳定键

**文件：**

- 新增：`src/publication/types.ts`
- 新增：`src/publication/source-reader.ts`
- 新增：`src/publication/keys.ts`
- 新增：`test/publication-source-reader.test.ts`
- 新增：`test/publication-keys.test.ts`

**步骤 1：写失败测试**

验证：

- `readOutboxBatch(db, afterSeq, limit)` 只返回 `(afterSeq, ...]`，按 seq 升序；
- `compactPublishEvents` 对同一 `event_type + aggregate_key` 只保留最高 seq，但批次 `toSeq` 仍是原始最大 seq；
- 页面键为 `url_hash`；实体键为 `kind + canonical_norm`；
- 实例键优先规范化 URL，否则使用小写 host + 有效 port；两者都缺失时使用来源 `instance_id` 并标记弱键；
- 来源路径只生成 SHA-256 指纹，日志对象不包含原路径。

**步骤 2：确认失败**

```bash
npx vitest run test/publication-source-reader.test.ts test/publication-keys.test.ts
```

**步骤 3：实现读取模型**

`source-reader.ts` 定义：

```ts
export function readOutboxBatch(db: SqliteDatabase, afterSeq: number, limit: number): OutboxBatch;
export function compactPublishEvents(events: readonly PublishEvent[]): CompactedEvent[];
export function readPageBundle(db: SqliteDatabase, urlHash: string): PageBundle | null;
export function readEntityBundle(db: SqliteDatabase, entityId: string): EntityBundle | null;
export function readReferenceBundle(db: SqliteDatabase): ReferenceBundle;
export function readRunSnapshot(db: SqliteDatabase, runId: string): PublishedRunSnapshot | null;
```

读取采用只读连接和短查询，不在来源库开启写事务。页面 bundle 包含 page、links、labels、extraction、aggregator、aggregator summary、page-entity 引用；实体 bundle 包含 entity、aliases、domains、instances、GitHub/protocol/domain summaries。

**步骤 4：实现稳定键与摘要**

`keys.ts` 统一 URL、host、port、实体自然键与 SHA-256 摘要。规范化函数必须纯函数，不访问数据库。

**步骤 5：验证并提交**

```bash
npx vitest run test/publication-source-reader.test.ts test/publication-keys.test.ts
git add src/publication/types.ts src/publication/source-reader.ts src/publication/keys.ts test/publication-source-reader.test.ts test/publication-keys.test.ts
git commit -m "feat(publication): read and compact source events"
```

## Task 4：实现无损冲突策略和审计记录

**文件：**

- 新增：`src/publication/merge-policy.ts`
- 新增：`src/publication/audit.ts`
- 新增：`test/publication-merge-policy.test.ts`

**步骤 1：写失败测试**

至少覆盖：

- `status='ok'` 且正文非空的较新页面覆盖较旧成功页面；
- failed/skipped/空正文页面永不覆盖已有成功页面；
- 新记录不存在时也不把 failed/空页面发布为业务成果；
- 空摘要、空实体元数据不擦除主库非空字段；
- 较旧 `updated_at` 不覆盖较新实体或实例；
- 同内容摘要判定为 `unchanged`；
- 被替换页面的历史摘要只有 `content_hash`、长度、状态和来源，不含正文；
- 冲突分类为 `stale_source`、`invalid_source`、`identity_conflict` 或 `target_newer`。

**步骤 2：确认失败**

```bash
npx vitest run test/publication-merge-policy.test.ts
```

**步骤 3：实现纯策略函数**

`merge-policy.ts` 导出 `decidePageMerge`、`decideTimestampedMerge`、`mergeNonEmptyFields` 和 `summarizeForHistory`。返回值统一为：

```ts
type MergeDecision =
  | { action: 'insert' | 'update'; reason: string }
  | { action: 'unchanged' | 'skip' | 'conflict'; reason: string };
```

业务时间缺失时只允许填空，不允许覆盖已有非空值。

**步骤 4：实现审计写入**

`audit.ts` 负责写 `publish_record_map`、`published_record_history` 和 `publish_conflicts`。所有写入都接收 Publisher 的目标事务连接；审计记录和业务写入必须同事务提交。

**步骤 5：验证并提交**

```bash
npx vitest run test/publication-merge-policy.test.ts
git add src/publication/merge-policy.ts src/publication/audit.ts test/publication-merge-policy.test.ts
git commit -m "feat(publication): enforce lossless merge policy"
```

## Task 5：实现实体映射与业务 bundle 合并

**文件：**

- 新增：`src/publication/entity-mapper.ts`
- 新增：`src/publication/target-writer.ts`
- 新增：`test/publication-target-writer.test.ts`

**步骤 1：写失败测试**

使用两个临时 SQLite 覆盖：

1. 相同 `kind + canonical_norm` 的来源实体归到一个目标实体；
2. 来源 `entity_id` 冲突时生成新目标 ID 并永久记录 map；
3. alias 已绑定其他实体时不改绑，写 `identity_conflict`；
4. 页面、链接、标签、抽取、page-entity 关系在一个事务中出现；
5. 同一 URL 或同一 host+port 的实例不重复；
6. 来源失败页面不能替换目标成功页面；
7. GitHub/protocol/aggregator/domain 摘要只以更新且非空内容覆盖；
8. 重放同一 bundle 后业务表计数不增加。

**步骤 2：确认失败**

```bash
npx vitest run test/publication-target-writer.test.ts
```

**步骤 3：实现实体映射**

映射顺序固定为：已有 `publish_entity_map` → 目标相同 `kind + canonical_norm` → 可安全复用来源 ID → 新 UUID。每次映射写入来源 ID、目标 ID、自然键、批次和时间。

**步骤 4：实现目标写入器**

`target-writer.ts` 导出：

```ts
export function mergePageBundle(ctx: PublishContext, bundle: PageBundle): MergeCounts;
export function mergeEntityBundle(ctx: PublishContext, bundle: EntityBundle): MergeCounts;
export function mergeReferenceBundle(ctx: PublishContext, bundle: ReferenceBundle): MergeCounts;
export function mergeRunSnapshot(ctx: PublishContext, snapshot: PublishedRunSnapshot): MergeCounts;
```

页面更新时仅在成功页面真正胜出后替换其 links。删除仅用于“替换该页面的旧 links”，不得按来源缺失删除主库页面、实体或实例。`edges`、FTS 和向量索引不在该业务事务中重建。

**步骤 5：验证并提交**

```bash
npx vitest run test/publication-target-writer.test.ts
git add src/publication/entity-mapper.ts src/publication/target-writer.ts test/publication-target-writer.test.ts
git commit -m "feat(publication): merge business bundles idempotently"
```

## Task 6：实现 Publisher 批次、水位、锁和结构化日志

**文件：**

- 新增：`src/publication/publisher.ts`
- 新增：`src/publication/log.ts`
- 新增：`test/publication-publisher.test.ts`

**步骤 1：写失败测试**

验证：

- 一批业务数据、审计和 `last_seq` 在同一目标事务提交；
- 在事务提交前注入异常时水位不前移；
- 重跑从原水位继续且不重复；
- 同一 source 锁已占用时返回 `lock_busy`，不写业务表；
- source 不可读、schema 不匹配、目标 busy、业务冲突、索引失败分开记录；
- 成功日志包含 `batch_id/source_id/from_seq/to_seq/events/inserted/updated/unchanged/conflicts/duration_ms/backlog`；
- 日志不包含数据库真实路径和页面正文；
- 连续失败计数和 `index_pending` 状态可恢复。

**步骤 2：确认失败**

```bash
npx vitest run test/publication-publisher.test.ts
```

**步骤 3：实现单批发布**

```ts
export function publishOnce(options: PublishOptions): PublishResult;
export function publishUntilDrained(options: PublishOptions): PublishResult[];
```

流程固定为：注册/刷新来源 → 获取 `publisher:<source_id>` 锁 → 读取水位 → 读取并压缩事件 → 开启目标 `IMMEDIATE` 事务 → 合并业务数据和快照 → 写批次/审计 → 推进水位 → 提交 → 释放锁 → 维护派生索引。空批次仍刷新 `last_seen_at`，但不伪造成功业务发布。

**步骤 4：实现日志**

控制台每批输出一行稳定前缀 `[publication.batch]` 的 JSON；失败输出 `[publication.error]`，包含稳定 `error_class` 和脱敏错误信息。另将批次状态写入 `publish_batches`，供 Web 查询。

**步骤 5：验证并提交**

```bash
npx vitest run test/publication-publisher.test.ts
git add src/publication/publisher.ts src/publication/log.ts test/publication-publisher.test.ts
git commit -m "feat(publication): publish batches with durable watermarks"
```

## Task 7：实现首次全量引导与一致性扫描

**文件：**

- 新增：`src/publication/bootstrap.ts`
- 新增：`src/publication/consistency.ts`
- 新增：`test/publication-bootstrap.test.ts`

**步骤 1：写失败测试**

覆盖：

- online backup 快照记录快照时的 `max(seq)`；
- 全量引导按稳定键发布已有 pages/entities/instances/summaries；
- 全量成功后水位等于快照 `max(seq)`，随后消费快照后的新事件；
- 全量中断不更新正式水位；
- 主库原有数据注册为 `legacy-main` 来源且不被清空；
- dry-run 只输出计数和冲突，不改目标；
- 一致性扫描可为漏事件的业务行补事件，不修改业务数据。

**步骤 2：确认失败**

```bash
npx vitest run test/publication-bootstrap.test.ts
```

**步骤 3：实现引导器**

`bootstrapSource` 使用 better-sqlite3 的 `backup()` 生成来源快照；在快照上分页读取业务键，复用 Task 5 的 bundle 合并函数。正式目标写入前要求显式传入已验证 backup 路径；不接受覆盖原库的路径。

**步骤 4：实现一致性扫描**

扫描 `updated_at/fetched_at` 晚于来源最近成功发布时刻的页面、实体、实例和摘要，为缺失聚合键补写 Outbox。默认每日运行，支持 `--check-only`。

**步骤 5：验证并提交**

```bash
npx vitest run test/publication-bootstrap.test.ts
git add src/publication/bootstrap.ts src/publication/consistency.ts test/publication-bootstrap.test.ts
git commit -m "feat(publication): bootstrap existing source data"
```

## Task 8：提供 Publisher CLI 与 10 分钟 supervisor

**文件：**

- 新增：`src/publisher.ts`
- 修改：`package.json`
- 新增：`scripts/run-publisher.sh`
- 新增：`test/publisher-args.test.ts`

**步骤 1：写失败测试**

验证参数：`--source-db`、`--target-db`、`--source-id`、`--display-name` 必填；支持 `--once`、`--drain`、`--bootstrap`、`--dry-run`、`--batch-size`、`--interval-seconds`、`--consistency-check`。拒绝 source 与 target 指向同一文件，拒绝 batch/interval 非正数。

**步骤 2：确认失败**

```bash
npx vitest run test/publisher-args.test.ts
```

**步骤 3：实现 CLI**

在 `package.json` 增加：

```json
"publisher": "tsx src/publisher.ts"
```

正常循环默认 600 秒；`--once --drain` 消费到当前积压为零后退出。退出码：成功 0，参数错误 2，发布失败 1，锁被占用且已有实例健康运行时 0。

**步骤 4：实现 supervisor 脚本**

`scripts/run-publisher.sh` 使用显式参数启动 CLI，处理 TERM/INT，失败采用有上限退避。脚本不得读取或打印 `.env` 内容；数据库路径通过启动参数传入。

**步骤 5：验证并提交**

```bash
npx vitest run test/publisher-args.test.ts test/publication-publisher.test.ts
npm run build
git add src/publisher.ts package.json scripts/run-publisher.sh test/publisher-args.test.ts
git commit -m "feat(publication): add publisher service CLI"
```

## Task 9：将派生索引写入职责移给 Publisher

**文件：**

- 新增：`src/publication/index-maintainer.ts`
- 修改：`src/interfaces/http/server.ts`
- 修改：`src/interfaces/http/routes/search.ts`
- 修改：`src/server.ts`
- 修改：`test/dashboard.test.ts`
- 新增：`test/publication-index-maintainer.test.ts`

**步骤 1：写失败测试**

验证 Publisher 业务提交后重建 FTS 并清除 dirty；索引失败时业务水位保留、批次标记 `index_pending`；下一次可单独修复。验证 Web 使用 `openReadOnlyDatabase` 打开统一主库，启动时不调用 `rebuildFts/startReindex`，写索引 API 在只读模式返回 409 和明确错误。问答 LLM 用量写入 `--runtime-db` 指定的独立可写账本，主库文件保持只读。

**步骤 2：确认失败**

```bash
npx vitest run test/publication-index-maintainer.test.ts test/dashboard.test.ts
```

**步骤 3：实现索引维护器**

Publisher 每批有业务变更时重建 FTS；向量索引沿用 dirty/pending 状态并可由 Publisher 独立补建。初次全量引导后执行完整 FTS 和向量重建。索引异常不能回滚已提交业务数据。

**步骤 4：切换 Web 只读连接**

`ServerArgs` 增加必需的 `runtimeDb`，CLI 通过 `--runtime-db` 显式传入。`runServer` 用 `openReadOnlyDatabase(args.db)` 打开统一主库，同时用 `openWritableDatabase(args.runtimeDb)` 安装问答 `BudgetLedger`；两条路径必须不同。移除 Web 启动写索引和 reindex timer。保留搜索读取；手动“重建索引”端点在只读部署中只返回操作说明，不尝试写主库。关闭服务时同时关闭两个连接并卸载 ledger。

**步骤 5：验证并提交**

```bash
npx vitest run test/publication-index-maintainer.test.ts test/dashboard.test.ts test/structure-refactor.test.ts
npm run build
git add src/publication/index-maintainer.ts src/interfaces/http/server.ts src/interfaces/http/routes/search.ts src/server.ts test/publication-index-maintainer.test.ts test/dashboard.test.ts
git commit -m "refactor(web): make publisher own search indexes"
```

## Task 10：在 Web 展示来源、延迟和失败状态

**文件：**

- 新增：`src/dashboard/publication.ts`
- 修改：`src/interfaces/http/routes/dashboard.ts`
- 修改：`src/dashboard/index.html`
- 修改：`src/dashboard/client.js`
- 修改：`src/dashboard/styles.css`
- 修改：`test/dashboard.test.ts`

**步骤 1：写失败测试**

`GET /api/publication` 返回：最近成功时间、来源 display name、run、last seq、outbox max seq、积压、最近批次、连续失败、`index_pending`。响应不得包含来源真实路径。超过 20 分钟无成功发布或连续三批失败时 `health='delayed'`。

**步骤 2：确认失败**

```bash
npx vitest run test/dashboard.test.ts
```

**步骤 3：实现查询和 API**

查询只读 publication 表；旧库缺表时返回 `health='unconfigured'`，不能导致 `/api/snapshot` 500。响应设置 `cache-control: no-store`。

**步骤 4：实现状态条**

看板顶部显示“最近发布、来源、当前 run、积压、状态”。正常为绿色，10–20 分钟为提示，超过 20 分钟或连续三次失败为红色。页面只展示 `display_name`。

**步骤 5：验证并提交**

```bash
npx vitest run test/dashboard.test.ts
npm run build
git add src/dashboard/publication.ts src/interfaces/http/routes/dashboard.ts src/dashboard/index.html src/dashboard/client.js src/dashboard/styles.css test/dashboard.test.ts
git commit -m "feat(dashboard): show publication freshness"
```

## Task 11：全量验证、生产副本演练与安全上线

**文件：**

- 新增：`docs/operations/incremental-publication-runbook.md`
- 修改：`README.md`

**步骤 1：运行完整代码验证**

在独立 worktree 的 `datasearch-dev` 等价构建环境执行：

```bash
npm test
npm run build
git diff --check
```

预期：全部通过；若出现与本功能无关的失败，只记录，不顺手修改。

**步骤 2：独立代码审查**

按 `code-review-and-quality` 检查：数据丢失风险、事务边界、并发锁、路径脱敏、失败分类、测试遗漏。修复高/中风险问题后重跑相关测试和全量测试。

**步骤 3：写运维手册**

手册包含：

- source 初始化 migration；
- 主库/来源 online backup 和 `integrity_check`；
- dry-run、bootstrap、once/drain、10 分钟循环命令；
- 批次日志字段和告警排查；
- 停 Publisher、恢复 backup、重放水位的回滚步骤；
- 当前运行未结束前只用旁路进程，禁止重启承载 worker 的容器。

所有示例使用容器内 `/shared-data/...` 路径，不再写已不存在的 `/data/huanghao/datasearch/data-search`。

**步骤 4：对生产副本演练**

1. 读取容器与进程状态，确认当前 Pipeline PID 和数据库路径；
2. 对 `budget20.db` 与 `run-underwater3/pipeline.db` 做带 UTC 时间戳的 online backup；
3. 对两个 backup 执行 `PRAGMA integrity_check`；
4. 在主库 backup 的工作副本运行 `--bootstrap --dry-run` 并保存脱敏计数；
5. 在工作副本执行正式 bootstrap，再执行两次 `--once --drain`；
6. 比较第二次前后 pages/entities/asset_instances 计数不变；
7. 在旁路端口启动只读 Web，检查 `/api/snapshot`、`/api/publication`、搜索和分页；
8. 注入来源失败页面，确认不覆盖副本成功页面。

任何一步失败都停止正式上线，不触碰正式主库。

**步骤 5：受控正式发布**

仅在副本演练、全量测试和构建全部成功后：

1. 显式迁移运行库以启用 Outbox；
2. 记录启用时的 outbox seq 和 Pipeline 健康状态；
3. 对正式主库再次 online backup；
4. 执行正式 bootstrap 和 `--once --drain`；
5. 启动 600 秒 Publisher 旁路服务；
6. 观察至少两个发布周期，确认水位前进、积压下降、Web 主库计数增长；
7. 当前 Pipeline 结束或进入维护窗口后，再把 8888 切到独立只读 Web；
8. 切换后保留旧 Web 可回退，至少观察一个完整发布周期。

**步骤 6：提交文档**

```bash
git add docs/operations/incremental-publication-runbook.md README.md
git commit -m "docs: add incremental publication runbook"
```

**步骤 7：最终验收记录**

最终报告必须列出：

- 分支、HEAD 和未推送提交；
- 测试文件数/测试数与构建结果；
- backup 文件名与 integrity check 结果，但不输出敏感宿主路径；
- bootstrap 插入、更新、跳过、冲突计数；
- 两个增量周期的 from/to seq、积压和耗时；
- Web 发布前后页面、实体、实例数量；
- 正在运行 Pipeline 是否未被中断；
- 是否已推送 Gitee。未经用户明确要求，不自动推送。
