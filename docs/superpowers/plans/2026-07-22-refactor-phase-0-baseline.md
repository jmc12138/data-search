# A 基线冻结与对照工具实施计划

> **供执行代理使用：** 必须使用 `executing-plans` 按任务执行；只有用户明确要求代理并行时才使用
> `subagent-driven-development`。每个步骤用 checkbox 跟踪，行为代码先写失败测试，验证通过后创建原子提交。

**目标：** 在不改变 A 业务行为、不调用付费 API 的前提下，冻结可执行的功能、CLI、HTTP、数据库和
provider 基线，为 B 的逐项等价验证提供稳定输入和机器可判定证据。

**架构：** `contracts/parity/` 保存版本化的声明式 contract 和纯合成 replay 数据，
`tools/parity/` 负责验证、SQLite online backup 和报告生成。所有测试使用临时数据库或内存数据库；
真实数据库只允许通过只读连接执行 online backup，A 与 B 永不写同一数据库。

**技术栈：** Node.js 22、TypeScript、Vitest、Zod、better-sqlite3、SQLite WAL、Python unittest、
PowerShell、SSH。

**主计划：** [`2026-07-22-full-refactor-master-plan.md`](2026-07-22-full-refactor-master-plan.md)

---

## 1. 文件职责

| 文件 | 职责 |
|---|---|
| `contracts/parity/features.json` | A 的完整功能清单、兼容级别和证据索引 |
| `contracts/parity/cli-cases.json` | 公共 CLI 的参数、默认值、错误和可观察副作用 contract |
| `contracts/parity/http-cases.json` | HTTP method/path/query/status/content-type/JSON 或 SSE 结构 contract |
| `contracts/parity/provider-fixtures/manifest.json` | 合成 provider 响应、请求签名和故障场景 |
| `tools/parity/feature-matrix.ts` | 读取、校验并审计功能矩阵 |
| `tools/parity/cli-contract.ts` | 执行纯参数 parser 或 help/source contract，不运行付费动作 |
| `tools/parity/http-contract.ts` | 对内存数据库执行 HTTP contract 并规范化响应 |
| `tools/parity/backup-db.ts` | 通过 SQLite online backup 生成一致副本 |
| `tools/parity/db-manifest.ts` | 生成 schema、计数和逐表内容 hash |
| `tools/parity/replay.ts` | 以 `fetch` 兼容接口回放成功和故障响应 |
| `tools/parity/baseline.ts` | 汇总远端环境、命令结果和所有 contract hash |
| `test/parity-*.test.ts` | 保证 contract 完整、离线、可重复且不泄漏凭证 |

Phase 0 不修改 `src/` 的运行逻辑。若测试发现某入口无法隔离验证，先把该入口记为 `inspection` contract；
只有另开提交并证明行为不变后，才允许从 A 提取纯 parser。

## 2. 固定功能清单

`features.json` 必须包含下列 ID，不能用较粗的“pipeline”一项覆盖多个外部表面：

```text
cli.search
cli.crawl-urls
cli.expand
cli.focus-crawl
cli.pipeline
cli.report
cli.extract
cli.search-expand
cli.score-candidates
cli.dashboard
cli.classify
cli.compare-labels
cli.dataset
cli.probe
ops.mig-check
ops.backfill-domains
ops.canon-categories
ops.gen-seeds
ops.domain-summaries
ops.finalize-tmp
http.dashboard
http.openai.models
http.openai.chat
http.snapshot
http.export
http.search
http.search.stream
http.search.export
http.search.stats
http.search.reindex
http.github.enrich
http.github.read
http.software.page
http.protocol.page
http.hardware.page
http.domains
http.timeseries
http.domain-summary
http.protocol-summary
http.aggregator-summary
task.crawl
task.classify
task.extract
task.keyword-generate
task.search-expand
task.candidate-score
task.github-enrich
task.protocol-summarize
task.aggregator-summarize
task.domain-summarize
task.index-rebuild
training.dataset
training.train
training.evaluate
training.predict
training.serve
training.smoke-data
```

每项使用以下结构：

```json
{
  "id": "cli.pipeline",
  "surface": "cli",
  "legacyEntries": ["npm run pipeline"],
  "compatibility": "exact",
  "inputs": ["argv", "environment", "seed-file", "sqlite"],
  "outputs": ["stdout", "artifact-directory", "sqlite"],
  "sideEffects": ["network", "paid-api", "file-write", "database-write"],
  "evidence": ["cli.pipeline.defaults", "cli.pipeline.invalid-limit", "replay.pipeline.minimal"]
}
```

`surface` 只允许 `cli|ops|http|task|training`；`compatibility` 只允许
`exact|normalized|migration-only`。A/B 正式切换报告中，`migration-only` 项必须明确映射到 B 的替代入口，
不能直接视为相等。

## 3. Task 0.1：建立远端隔离工作区并记录 A 基线

**文件：** 无。

- [ ] **Step 1：确认本地只包含计划文档改动**

Run:

```powershell
git status --short --branch
git diff -- docs/superpowers/plans
```

Expected: `others/.ssh`、`ssh` 和根目录 `AGENTS.md` 不进入 staged diff；不读取其中的凭证内容。

- [ ] **Step 2：确认远端 A 工作区状态**

Run:

```powershell
ssh -p 2284 huanghao@202.38.68.70 `
  'cd /data/huanghao/datasearch/data-search && git status --short --branch && git rev-parse HEAD'
```

Expected: 没有已修改或已暂存代码；当前已知的未跟踪 `AGENTS.md` 保留不动。若出现其他改动，停止创建
worktree，先判断是否会与本计划冲突。远端 HEAD 还必须能读取
`docs/superpowers/plans/2026-07-22-full-refactor-master-plan.md` 和本文件；缺少任一文档说明尚未完成计划提交同步，
此时不能创建 B。

- [ ] **Step 3：在远端运行 A 基线验证**

Run:

```powershell
ssh -p 2284 huanghao@202.38.68.70 `
  'docker exec -w /app datasearch-dev npm test && docker exec -w /app datasearch-dev npx tsc --noEmit && docker exec -w /app datasearch-dev npm run build && docker exec -w /app datasearch-dev python3 -m unittest discover -s training -p "test_*.py" -v'
```

Expected: TypeScript 测试、typecheck、build 和 Python 测试全部 exit code 0；记录实际 test 数量，不把本地
结果作为替代证据。

- [ ] **Step 4：创建 B 分支和远端 worktree**

Run:

```powershell
ssh -p 2284 huanghao@202.38.68.70 `
  'test ! -e /data/huanghao/datasearch/data-search-next && cd /data/huanghao/datasearch/data-search && git worktree add -b refactor/next-architecture /data/huanghao/datasearch/data-search-next HEAD && git worktree list'
```

Expected: A 位于 `data-search [main]`，B 位于 `data-search-next [refactor/next-architecture]`，两者 HEAD
相同。若分支已存在，先用 `git worktree list` 核对归属，不删除现有 worktree。

- [ ] **Step 5：创建 B 的独立开发容器**

`datasearch-dev` 的 `/app` 固定挂载 A，不能用于 B。为 B 创建独立容器和依赖 volume：

```powershell
ssh -p 2284 huanghao@202.38.68.70 `
  'if docker container inspect datasearch-next-dev >/dev/null 2>&1; then docker inspect datasearch-next-dev | grep -Fq /data/huanghao/datasearch/data-search-next; else docker volume create data-search-next-node_modules >/dev/null && docker run -d --name datasearch-next-dev --restart unless-stopped -v /data/huanghao/datasearch/data-search-next:/app -v /data/huanghao/datasearch/models:/models -v data-search-next-node_modules:/app/node_modules -w /app datasearch-dev:latest tail -f /dev/null; fi && docker exec -w /app datasearch-next-dev npm ci'
```

Expected: 容器保持运行；`docker inspect datasearch-next-dev` 显示 `/app` 来源为 `data-search-next`，
node_modules volume 与 A 不同。若同名容器已存在，先检查 mount；mount 正确就复用，mount 错误则停止执行并
报告，不能自动删除容器。

- [ ] **Step 6：验证 B 工作区没有凭证进入 Git**

Run:

```powershell
ssh -p 2284 huanghao@202.38.68.70 `
  'cd /data/huanghao/datasearch/data-search-next && git status --short && git ls-files | grep -E "(^|/)(\.env|id_rsa|id_ed25519|others/\.ssh|ssh)$"; test $? -eq 1'
```

Expected: 凭证匹配为空，命令整体 exit code 0。

## 4. Task 0.2：建立功能矩阵和完整性门禁

**Files:**

- Create: `contracts/parity/features.json`
- Create: `tools/parity/feature-matrix.ts`
- Test: `test/parity-feature-matrix.test.ts`
- Modify: `package.json`

- [ ] **Step 1：写功能矩阵失败测试**

测试必须断言三件事：固定 ID 集合完全一致、每个 ID 唯一、每个功能至少有一项证据；同时从
`package.json` 提取所有直接运行 `src/*.ts` 的公共脚本，确保每个脚本至少被一个 `cli.*` 功能引用。

```ts
import { describe, expect, it } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };
import { EXPECTED_FEATURE_IDS, loadFeatureMatrix } from '../tools/parity/feature-matrix.js';

describe('A 功能矩阵', () => {
  it('固定功能集合完整且没有重复 ID', () => {
    const features = loadFeatureMatrix();
    expect(features.map((item) => item.id).sort()).toEqual([...EXPECTED_FEATURE_IDS].sort());
    expect(new Set(features.map((item) => item.id)).size).toBe(features.length);
    expect(features.every((item) => item.evidence.length > 0)).toBe(true);
  });

  it('覆盖 package.json 中所有 A 公共运行入口', () => {
    const features = loadFeatureMatrix();
    const entries = Object.entries(packageJson.scripts)
      .filter(([, command]) => /\btsx\s+src\/|\bnode\s+dist\//.test(command))
      .map(([name]) => `npm run ${name}`);
    for (const entry of entries) {
      expect(features.some((item) => item.legacyEntries.includes(entry)), entry).toBe(true);
    }
  });
});
```

- [ ] **Step 2：运行测试确认失败**

Run: `npx vitest run test/parity-feature-matrix.test.ts`

Expected: FAIL，原因是 `tools/parity/feature-matrix.ts` 尚不存在。

- [ ] **Step 3：实现 schema、固定 ID 和 loader**

`feature-matrix.ts` 使用 Zod 严格校验，不允许未知字段：

```ts
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const EXPECTED_FEATURE_IDS = [
  'cli.search', 'cli.crawl-urls', 'cli.expand', 'cli.focus-crawl', 'cli.pipeline',
  'cli.report', 'cli.extract', 'cli.search-expand', 'cli.score-candidates',
  'cli.dashboard', 'cli.classify', 'cli.compare-labels', 'cli.dataset', 'cli.probe',
  'ops.mig-check', 'ops.backfill-domains', 'ops.canon-categories', 'ops.gen-seeds',
  'ops.domain-summaries', 'ops.finalize-tmp', 'http.dashboard', 'http.openai.models',
  'http.openai.chat', 'http.snapshot', 'http.export', 'http.search',
  'http.search.stream', 'http.search.export', 'http.search.stats', 'http.search.reindex',
  'http.github.enrich', 'http.github.read', 'http.software.page', 'http.protocol.page',
  'http.hardware.page', 'http.domains', 'http.timeseries', 'http.domain-summary',
  'http.protocol-summary', 'http.aggregator-summary', 'task.crawl', 'task.classify',
  'task.extract', 'task.keyword-generate', 'task.search-expand', 'task.candidate-score',
  'task.github-enrich', 'task.protocol-summarize', 'task.aggregator-summarize',
  'task.domain-summarize', 'task.index-rebuild', 'training.dataset', 'training.train',
  'training.evaluate', 'training.predict', 'training.serve', 'training.smoke-data',
] as const;

const Feature = z.object({
  id: z.string().regex(/^[a-z][a-z0-9.-]+$/),
  surface: z.enum(['cli', 'ops', 'http', 'task', 'training']),
  legacyEntries: z.array(z.string().min(1)).min(1),
  compatibility: z.enum(['exact', 'normalized', 'migration-only']),
  inputs: z.array(z.string().min(1)),
  outputs: z.array(z.string().min(1)),
  sideEffects: z.array(z.enum(['none', 'network', 'paid-api', 'file-read', 'file-write', 'database-read', 'database-write', 'process'])),
  evidence: z.array(z.string().min(1)).min(1),
}).strict();

export type Feature = z.infer<typeof Feature>;

export function loadFeatureMatrix(path = fileURLToPath(new URL('../../contracts/parity/features.json', import.meta.url))): Feature[] {
  return z.array(Feature).parse(JSON.parse(readFileSync(path, 'utf8')));
}
```

- [ ] **Step 4：写入 `features.json`**

按“固定功能清单”逐项写入 57 个对象。CLI 的 `legacyEntries` 使用实际 `npm run <script>`，同一入口的
`dev`、`start`、`crawl` 等别名放在同一数组；HTTP 使用 `<METHOD> <PATH>`；task 使用当前生产函数或表名；
training 使用实际 Python 模块命令。每项 evidence
必须引用 `cli-cases.json`、`http-cases.json`、现有测试名或 Phase 0 后续任务将创建的 replay case。

- [ ] **Step 5：加入命令并验证**

在 `package.json` 添加：

```json
"parity:features": "tsx tools/parity/feature-matrix.ts",
"test:parity": "vitest run test/parity-*.test.ts"
```

Run: `npx vitest run test/parity-feature-matrix.test.ts && npx tsc --noEmit`

Expected: PASS，TypeScript exit code 0。

- [ ] **Step 6：提交**

```powershell
git add contracts/parity/features.json tools/parity/feature-matrix.ts test/parity-feature-matrix.test.ts package.json
git diff --staged --check
git commit -m "test: freeze legacy feature inventory"
```

## 5. Task 0.3：固化 CLI 与 HTTP contract

**Files:**

- Create: `contracts/parity/cli-cases.json`
- Create: `contracts/parity/http-cases.json`
- Create: `tools/parity/cli-contract.ts`
- Create: `tools/parity/http-contract.ts`
- Test: `test/parity-cli-contract.test.ts`
- Test: `test/parity-http-contract.test.ts`

- [ ] **Step 1：写 CLI contract 失败测试**

每个 `cli.*` 功能必须至少有一个正常 case 和一个错误/help case。具有导出 parser 的入口使用
`kind: "parser"`；Commander 或顶层执行入口使用 `kind: "inspection"`，只检查 help/source 暴露的参数，
不进入网络或数据库动作。

```ts
import { describe, expect, it } from 'vitest';
import { loadFeatureMatrix } from '../tools/parity/feature-matrix.js';
import { loadCliCases, runCliCase } from '../tools/parity/cli-contract.js';

describe('A CLI contract', () => {
  const cases = loadCliCases();

  it('每个公共 CLI 至少有正常和错误/help case', () => {
    const ids = loadFeatureMatrix().filter((item) => item.surface === 'cli').map((item) => item.id);
    for (const id of ids) {
      expect(cases.some((item) => item.featureId === id && item.role === 'normal'), id).toBe(true);
      expect(cases.some((item) => item.featureId === id && item.role === 'error-or-help'), id).toBe(true);
    }
  });

  it.each(cases)('$id', async (contractCase) => {
    expect(await runCliCase(contractCase)).toEqual(contractCase.expected);
  });
});
```

- [ ] **Step 2：写 HTTP 路由清单失败测试**

`http-cases.json` 必须覆盖以下 method/path，根页面的 `/` 与 `/index.html` 分开记录：

```text
GET /
GET /index.html
GET /v1/models
POST /v1/chat/completions
GET /api/snapshot
GET /api/export
GET /api/search
GET /api/search/stream
GET /api/search/export
GET /api/search/stats
POST /api/search/reindex
POST /api/github/enrich
GET /api/github/status
GET /api/github/list
GET /api/software/page
GET /api/protocol/page
GET /api/hardware/page
GET /api/domains
GET /api/timeseries
GET /api/domain-summary/status
GET /api/github/get
POST /api/protocol/summarize
GET /api/protocol/status
GET /api/protocol/list
GET /api/protocol/get
POST /api/aggregator/enrich
GET /api/aggregator/status
GET /api/aggregator/get
```

测试从 `src/server.ts` 提取字面量路由并与 contract 的 `method path` 集合精确比较；新增或删除路由时，
contract 未同步就失败。每个 case 的 expected 必须是以下两种之一：

```json
{ "status": 200, "contentType": "application/json", "jsonKeys": ["rows", "total", "offset", "limit"] }
```

```json
{ "status": 200, "contentType": "text/event-stream", "events": ["meta", "delta", "done", "error"] }
```

- [ ] **Step 3：运行测试确认失败**

Run:

```powershell
npx vitest run test/parity-cli-contract.test.ts test/parity-http-contract.test.ts
```

Expected: FAIL，原因是 contract loader 尚不存在。

- [ ] **Step 4：实现 CLI runner**

`cli-contract.ts` 用 Zod 读取以下联合类型。`parser` 动态导入模块并比较返回对象或错误文本；
`inspection` 只读取已提交源码或执行 `--help`，并要求所有 `contains` 字符串存在。禁止 shell 字符串拼接，
子进程使用 `spawnSync(process.execPath, args, { shell: false })`。

```ts
const ParserCase = z.object({
  id: z.string(), featureId: z.string(), role: z.enum(['normal', 'error-or-help']),
  kind: z.literal('parser'), module: z.string(), exportName: z.string(),
  argv: z.array(z.string()), expected: z.union([
    z.object({ value: z.record(z.unknown()) }),
    z.object({ errorContains: z.string() }),
  ]),
}).strict();

const InspectionCase = z.object({
  id: z.string(), featureId: z.string(), role: z.enum(['normal', 'error-or-help']),
  kind: z.literal('inspection'), source: z.string(), contains: z.array(z.string()).min(1),
  expected: z.object({ matched: z.literal(true) }),
}).strict();
```

正常 parser case 至少冻结 `focus-crawl`、`pipeline`、`report`、`extract`、`search-expand`、
`score-candidates`、`dashboard`、`classify`、`dataset` 的默认值；错误 case 至少覆盖零/负数、非法 provider、
非法 format、非法 port、非法 threshold。`src/cli.ts` 的三个 Commander 子命令和其他顶层入口使用 inspection
case 冻结命令名与 flags。

- [ ] **Step 5：实现 HTTP runner**

`http-contract.ts` 复用 `applySchema` 和 `handleRequest`，为每个 case 创建新的内存数据库和可等待的
fake response。只执行三类离线路径：空库读请求、缺少必要参数的 400、设置临时 `ADMIN_TOKEN` 后缺
Authorization 的 401；会启动付费后台动作的正常 POST 只验证 401，不发送授权 token。响应规范化时删除
时间戳、随机 ID 和文件名日期，但保留 status、content-type、JSON 顶层 key 或 SSE event 名。

- [ ] **Step 6：写入完整 contract 数据并验证**

Run:

```powershell
npx vitest run test/parity-cli-contract.test.ts test/parity-http-contract.test.ts
npx vitest run test/dashboard.test.ts test/command-args.test.ts test/structure-refactor.test.ts
npx tsc --noEmit
```

Expected: 全部 PASS；测试输出中不出现 provider host，也没有网络请求。

- [ ] **Step 7：提交**

```powershell
git add contracts/parity/cli-cases.json contracts/parity/http-cases.json tools/parity/cli-contract.ts tools/parity/http-contract.ts test/parity-cli-contract.test.ts test/parity-http-contract.test.ts
git diff --staged --check
git commit -m "test: freeze legacy cli and http contracts"
```

## 6. Task 0.4：建立 SQLite online backup 和确定性 manifest

**Files:**

- Create: `tools/parity/backup-db.ts`
- Create: `tools/parity/db-manifest.ts`
- Test: `test/parity-db-snapshot.test.ts`
- Modify: `package.json`

- [ ] **Step 1：写 WAL 活动时的失败测试**

测试创建临时文件数据库，启用 WAL，在一个连接提交第一行并保持连接打开；执行 backup 后再向源库写入
第二行。断言备份只包含 backup 完成时的一致状态、`PRAGMA integrity_check` 为 `ok`、源库没有发生 schema
或数据变化。

```ts
it('在 WAL 活动时生成一致且只读的副本', async () => {
  const source = join(tempDir, 'source.db');
  const copy = join(tempDir, 'copy.db');
  const writer = new Database(source);
  writer.pragma('journal_mode = WAL');
  writer.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  writer.prepare('INSERT INTO items(value) VALUES (?)').run('before');

  await backupDatabase(source, copy);
  writer.prepare('INSERT INTO items(value) VALUES (?)').run('after');

  const snapshot = new Database(copy, { readonly: true });
  expect(snapshot.pragma('integrity_check', { simple: true })).toBe('ok');
  expect(snapshot.prepare('SELECT value FROM items ORDER BY id').all()).toEqual([{ value: 'before' }]);
  snapshot.close();
  writer.close();
});
```

- [ ] **Step 2：运行测试确认失败**

Run: `npx vitest run test/parity-db-snapshot.test.ts`

Expected: FAIL，原因是 `backupDatabase` 尚不存在。

- [ ] **Step 3：实现 online backup**

```ts
export async function backupDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  if (resolve(sourcePath) === resolve(destinationPath)) throw new Error('源数据库与目标数据库不能相同');
  if (existsSync(destinationPath)) throw new Error(`目标文件已存在: ${destinationPath}`);
  mkdirSync(dirname(destinationPath), { recursive: true });
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  try {
    await source.backup(destinationPath, { progress: () => 100 });
  } finally {
    source.close();
  }
}
```

CLI 参数固定为 `--source <path> --out <path>`，缺参数、同路径或目标已存在时 exit code 1，绝不自动覆盖。

- [ ] **Step 4：实现确定性 manifest**

`db-manifest.ts` 必须：

1. 从 `sqlite_master` 按 `type,name` 排序，规范化空白后计算 `schemaSha256`。
2. 排除 `sqlite_%` 内部对象。
3. 对每张表记录 `rowCount` 和 `contentSha256`。
4. 使用主键列排序；无主键时按全部列排序；通过 `.iterate()` 流式更新 hash。
5. `Buffer` 编码为 base64，整数/浮点/null/text 使用带类型前缀的稳定编码。
6. 默认只读取副本；拒绝 `-wal` 或 `-shm` 路径，不执行 `applySchema`。

manifest 结构固定为：

```ts
export interface DatabaseManifest {
  version: 1;
  sqliteVersion: string;
  schemaSha256: string;
  tables: Array<{ name: string; rowCount: number; contentSha256: string }>;
  databaseSha256: string;
}
```

- [ ] **Step 5：验证可重复性和加入脚本**

在 `package.json` 添加：

```json
"parity:backup": "tsx tools/parity/backup-db.ts",
"parity:manifest": "tsx tools/parity/db-manifest.ts"
```

Run:

```powershell
npx vitest run test/parity-db-snapshot.test.ts
npx tsc --noEmit
```

Expected: 同一副本连续生成两次 manifest 完全相等；改变任意单元格后只有对应表 hash 和 database hash
变化；全部 PASS。

- [ ] **Step 6：提交**

```powershell
git add tools/parity/backup-db.ts tools/parity/db-manifest.ts test/parity-db-snapshot.test.ts package.json
git diff --staged --check
git commit -m "test: add deterministic sqlite baseline snapshots"
```

## 7. Task 0.5：建立脱敏 provider replay

**Files:**

- Create: `contracts/parity/provider-fixtures/manifest.json`
- Create: `tools/parity/replay.ts`
- Test: `test/parity-provider-replay.test.ts`
- Modify: `.gitignore`

- [ ] **Step 1：写 replay 和凭证扫描失败测试**

固定 provider 集合为 `http|llm|search|github|qwen`，每个 provider 必须有
`success|rate-limit|server-error|timeout|malformed-json` 五种场景。测试同时扫描 manifest 的 key 与 value，
拒绝 Authorization、Cookie、Set-Cookie、私网 IP、疑似 API key、Bearer token 和 PEM 标记。

```ts
const providers = ['http', 'llm', 'search', 'github', 'qwen'];
const scenarios = ['success', 'rate-limit', 'server-error', 'timeout', 'malformed-json'];

for (const provider of providers) {
  for (const scenario of scenarios) {
    expect(fixtures.some((item) => item.provider === provider && item.scenario === scenario), `${provider}/${scenario}`).toBe(true);
  }
}
expect(scanFixtureSecrets(fixtures)).toEqual([]);
```

- [ ] **Step 2：运行测试确认失败**

Run: `npx vitest run test/parity-provider-replay.test.ts`

Expected: FAIL，原因是 fixture manifest 和 replay loader 尚不存在。

- [ ] **Step 3：定义合成 fixture**

每条记录使用如下结构，body 只包含 `.test` 域名和人工合成文本：

```json
{
  "id": "search.rate-limit",
  "provider": "search",
  "scenario": "rate-limit",
  "request": {
    "method": "POST",
    "url": "https://search-provider.test/query",
    "bodySha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  },
  "response": {
    "status": 429,
    "headers": { "content-type": "application/json", "retry-after": "2" },
    "bodyText": "{\"error\":\"rate limited\"}",
    "delayMs": 0
  }
}
```

`timeout` 使用 `delayMs: 60000`，测试以 fake timer 和 `AbortController` 取消；`malformed-json` 的 status
为 200、bodyText 为不完整 JSON。request signature 只保留 method、规范化 URL、body hash，不保存 headers
和原始 prompt。

- [ ] **Step 4：实现 replay fetch**

```ts
export function createReplayFetch(fixtures: ReplayFixture[]): typeof fetch {
  return async (input, init = {}) => {
    const request = new Request(input, init);
    const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.clone().text();
    const signature = await requestSignature(request.method, request.url, body);
    const fixture = fixtures.find((item) => signaturesEqual(item.request, signature));
    if (!fixture) throw new Error(`没有 replay fixture: ${signature.method} ${signature.url} ${signature.bodySha256}`);
    await abortableDelay(fixture.response.delayMs, request.signal);
    return new Response(fixture.response.bodyText, {
      status: fixture.response.status,
      headers: fixture.response.headers,
    });
  };
}
```

`requestSignature` 删除 query 中的 `key|token|secret|authorization`，其余 query 参数按 key/value 排序；
JSON body 递归删除同名敏感字段并稳定排序后再 hash。任何未命中 fixture 都直接失败，不回退真实网络。

- [ ] **Step 5：忽略运行期录制目录并验证**

在 `.gitignore` 增加：

```gitignore
# A/B 对照运行产物；只提交 contracts/parity 下的人工合成固件
data/parity/
contracts/parity/provider-fixtures/recorded-private/
```

Run:

```powershell
npx vitest run test/parity-provider-replay.test.ts
npx tsc --noEmit
```

Expected: 25 个 provider/scenario 组合全部可回放；timeout 可取消；测试中把疑似 token 注入任意字段时会
得到明确扫描结果；全部 PASS。

- [ ] **Step 6：提交**

```powershell
git add contracts/parity/provider-fixtures/manifest.json tools/parity/replay.ts test/parity-provider-replay.test.ts .gitignore
git diff --staged --check
git commit -m "test: add sanitized provider replay fixtures"
```

## 8. Task 0.6：生成可审计基线报告

**Files:**

- Create: `tools/parity/baseline.ts`
- Test: `test/parity-baseline.test.ts`
- Modify: `package.json`

- [ ] **Step 1：写报告聚合失败测试**

测试向 `buildBaselineReport` 注入 fake command runner，断言报告包含 commit、环境、contract hash、数据库
manifest hash、每条命令的 exit code 和耗时；任一命令失败时 `passed` 必须为 false。

```ts
expect(buildBaselineReport(input)).toEqual({
  version: 1,
  commit: '0123456789abcdef',
  environment: { node: 'v22.0.0', python: '3.12.0', sqlite: '3.49.1', platform: 'linux' },
  contracts: { features: 'f1', cli: 'f2', http: 'f3', providers: 'f4', database: 'f5' },
  checks: [
    { name: 'typescript-tests', command: 'npm test', exitCode: 0, durationMs: 1200 },
  ],
  passed: true,
});
```

- [ ] **Step 2：运行测试确认失败**

Run: `npx vitest run test/parity-baseline.test.ts`

Expected: FAIL，原因是 `buildBaselineReport` 尚不存在。

- [ ] **Step 3：实现基线 runner**

实际 runner 顺序执行以下命令并记录结果，不能因第一项失败而跳过后续证据收集：

```ts
export const BASELINE_CHECKS = [
  ['typescript-tests', 'npm', ['test']],
  ['typescript-typecheck', 'npx', ['tsc', '--noEmit']],
  ['typescript-build', 'npm', ['run', 'build']],
  ['python-tests', 'python3', ['-m', 'unittest', 'discover', '-s', 'training', '-p', 'test_*.py', '-v']],
  ['parity-tests', 'npx', ['vitest', 'run', 'test/parity-*.test.ts']],
] as const;
```

使用 `spawnSync(command, args, { shell: false, encoding: 'utf8' })`；报告不保存完整 stdout/stderr，只保存
末尾 40 行并先经过密钥/私网 IP 脱敏。输出路径为
`data/parity/baseline-<commit前12位>.json`，文件已由 Task 0.5 的 `.gitignore` 排除。

- [ ] **Step 4：加入脚本并执行单测**

在 `package.json` 添加：

```json
"parity:baseline": "tsx tools/parity/baseline.ts"
```

Run:

```powershell
npx vitest run test/parity-baseline.test.ts
npx tsc --noEmit
```

Expected: PASS。

- [ ] **Step 5：在远端 B worktree 生成正式 A 基线报告**

先从 A 的 online backup 生成 manifest，再运行报告：

```powershell
ssh -p 2284 huanghao@202.38.68.70 `
  'cd /data/huanghao/datasearch/data-search-next && mkdir -p data/parity && npm run parity:backup -- --source /data/huanghao/datasearch/data-search/data/crawl.db --out data/parity/a-baseline.db && npm run parity:manifest -- --db data/parity/a-baseline.db --out data/parity/a-baseline.manifest.json && npm run parity:baseline -- --db-manifest data/parity/a-baseline.manifest.json'
```

Expected: exit code 0，报告 `passed: true`，报告 commit 与 `git rev-parse HEAD` 一致。源数据库的 mtime、
size 和 manifest 在操作前后不变；若实际数据库路径不是 `data/crawl.db`，只替换 `--source` 的已确认路径。

- [ ] **Step 6：checkpoint 自检**

Run:

```powershell
rg -n "TB[D]|FIXM[E]|implement[[:space:]]later|fill[[:space:]]in" contracts/parity tools/parity test/parity-*.test.ts
git diff --check HEAD~4..HEAD
git status --short
```

Expected: 扫描无结果，diff check 无错误，`data/parity/` 不出现在 status 中，用户未跟踪的 `AGENTS.md`
仍未提交。

- [ ] **Step 7：提交**

```powershell
git add tools/parity/baseline.ts test/parity-baseline.test.ts package.json
git diff --staged --check
git commit -m "test: generate auditable legacy baseline report"
```

## 9. Checkpoint 0 验收

- [ ] `features.json` 精确覆盖固定功能清单，所有 evidence 均可解析。
- [ ] CLI contract 覆盖全部公共脚本的正常与错误/help 表面。
- [ ] HTTP contract 与 `src/server.ts` 的 28 个 method/path 精确一致。
- [ ] provider replay 共 25 种组合，零网络、可取消且通过凭证扫描。
- [ ] SQLite online backup 在 WAL 活动时一致，manifest 连续两次相同。
- [ ] 远端 TypeScript 测试、typecheck、build、Python 测试和 parity tests 全部通过。
- [ ] 基线报告绑定 A commit 和所有 contract/database hash。
- [ ] A 与 B 工作区未互相导入、未写同一数据库、未提交真实数据或凭证。

通过本 checkpoint 后，更新主计划的阶段 0 为 `completed`，将阶段 1 标为 `in_progress`；不得提前迁移
业务模块，也不得修改 main 的默认运行入口。
