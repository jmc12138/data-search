# Publication Entity Children Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Publisher 完整、可审计、幂等地修复实体的 GitHub 信息、协议摘要和领域摘要，使主库 Web 筛选结果与源库一致；修复后切换为 Pipeline 直写主库。

**Architecture:** 保持现有 `EntityBundle` 与目标实体映射边界不变，只在 `mergeEntityChildren()` 内增加三类时间戳子记录写入。沿用 `decideTimestampedMerge()`、`recordPublishMap()`、`recordPublishedHistory()` 和 `recordConflict()`，然后通过新快照完整重放修复生产数据。历史修复完成后移除常驻 Publisher，后续 Pipeline 显式直写 `/shared-data/budget20.db`。

**Tech Stack:** TypeScript、better-sqlite3、Vitest、Docker Compose、SQLite online backup。

---

### Task 1: 复现实体子记录丢失

**Files:**
- Modify: `test/publication-target-writer.test.ts`

- [ ] **Step 1: 写失败测试**

构造一个映射到既有目标实体的 `EntityBundle`，同时携带 `domains`、`githubRepo`、`protocolSummary` 和 `domainSummaries`。断言三类子表均使用目标实体 ID，并断言：

```ts
expect(softwarePage(target, {
  offset: 0,
  limit: 10,
  domain: 'underwater_acoustic',
  port: '1',
}).total).toBe(1);
```

- [ ] **Step 2: 验证测试先失败**

Run: `npx vitest run test/publication-target-writer.test.ts`

Expected: 新测试失败，`github_repos`、`protocol_summaries` 或 `entity_domain_summaries` 查不到目标记录，Web 精确筛选总数为 0。

### Task 2: 补齐子记录合并

**Files:**
- Modify: `src/publication/target-writer.ts`
- Modify: `src/dashboard/data.ts`
- Test: `test/publication-target-writer.test.ts`

- [ ] **Step 1: 实现三类合并函数**

每个函数先把源 `entity_id` 改为目标 ID，再读取现有记录并调用：

```ts
const decision = decideTimestampedMerge(existing ?? null, incoming, 'fetched_at');
```

`target_newer` 写入冲突；`same_content` 计为 unchanged；insert/update 使用固定列 UPSERT，并记录发布映射和覆盖历史。

- [ ] **Step 2: 在实体事务中调用**

```ts
if (bundle.githubRepo) add(out, mergeEntityChild(ctx, bundle.githubRepo, targetId, GITHUB_REPO_SPEC));
if (bundle.protocolSummary) add(out, mergeEntityChild(ctx, bundle.protocolSummary, targetId, PROTOCOL_SUMMARY_SPEC));
for (const summary of bundle.domainSummaries) {
  add(out, mergeEntityChild(ctx, summary, targetId, ENTITY_DOMAIN_SUMMARY_SPEC));
}
```

- [ ] **Step 3: 验证定向测试转绿**

将测试中的实体 canonical 与 GitHub canonical 设为不同值，并把 `SoftwareRepo` 的 GitHub JOIN 和网口 EXISTS 从 canonical 改为稳定的 `entity_id`。

Run: `npx vitest run test/publication-target-writer.test.ts`

Expected: 全部通过。

### Task 3: 回归验证与生产副本演练

**Files:**
- No source changes

- [ ] **Step 1: 运行全量验证**

Run: `npm test`

Expected: 所有测试通过。

Run: `npm run build`

Expected: TypeScript 编译成功。

Run: `git diff --check`

Expected: 无输出。

- [ ] **Step 2: 在生产数据库副本上重新 Bootstrap**

使用独立目标副本和新快照运行 `npm run publisher -- --bootstrap`，然后对源副本与目标副本执行相同的 `softwarePage` 查询。

Expected: 源库 `underwater_acoustic + port=1` 的 canonical 集合在目标中缺失 0 条；目标可额外保留主库原有记录。目标完整性为 `ok`，发布积压为 0。

### Task 4: 提交、部署与修复生产数据

**Files:**
- Commit all files above

- [ ] **Step 1: 审查并提交**

Run: `git diff --staged --check`

Expected: 无输出。

Commit: `fix: publish entity enrichment records`

- [ ] **Step 2: 推送 Gitee 并快进生产分支**

Run: `git push origin feature/incremental-publication`

Run: `git -C /archive/datasearch2/datasearch merge --ff-only feature/incremental-publication`

Run: `git -C /archive/datasearch2/datasearch push origin HEAD:restore/original-20260722`

- [ ] **Step 3: 备份并执行生产 Bootstrap**

停止 Publisher 和 Web，在线备份 `/shared-data/budget20.db`，使用新的快照路径重跑 Bootstrap，随后恢复两个服务。

Expected: 源库 144 条“水声 + 有网口”在主库中缺失 0 条；目标总数允许包含主库原有记录。数据库完整性为 `ok`。

### Task 5: 切换为主库直写

**Files:**
- Modify: `docs/operations/incremental-publication-runbook.md`
- Modify: `docs/data-search-项目结构与运行现状.md`
- Modify: `/archive/datasearch2/datasearch-docker/docker-compose.yml`

- [ ] **Step 1: 退役常驻 Publisher**

停止并移除 `datasearch-publisher`，从 Compose 删除 `publisher` 服务，并把旧来源注册设为 disabled。

- [ ] **Step 2: 固化直写约束**

确认主库 `publication_settings.outbox_enabled=0`；今后的 Pipeline 必须显式传入 `--db /shared-data/budget20.db`，旧来源库只读归档。

- [ ] **Step 3: 重启并验收 Web**

重启 `datasearch-dev`，检查健康状态、`/api/software/page?domain=underwater_acoustic&port=1`、数据库完整性以及 Publisher 容器不存在。
