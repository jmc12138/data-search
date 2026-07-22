import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import { runConcurrent, tokenSnapshot, estimatedCostUsd } from './llm.js';
import { ArgError, parseNonNegInt, parsePositiveFloat, parseRequiredString } from './args.js';
import { BudgetLedger } from './llm/budget.js';
import { applySchema } from './storage/schema.js';
import { isMainModule } from './main-module.js';
import { reexecWithProxychainsIfNeeded } from './proxychains.js';
import { runWatchLoop } from './worker-loop.js';
import { MIN_BODY_CHARS } from './runtime-constants.js';
import { flashExtractor, type Extractor } from './extraction/extractor.js';
import { EntityRegistry } from './extraction/registry.js';
import { loadEntitySeeds } from './extraction/seed.js';
import { CandidateStore, type CandidateInput } from './discovery/candidate-store.js';
import { KeywordStore } from './discovery/keyword-store.js';
import { keywordsForEntities } from './discovery/keyword-gen.js';

type DB = InstanceType<typeof Database>;

export interface ExtractArgs {
  db: string;
  limit: number;
  concurrency: number;
  feedback: boolean;
  watch: boolean;
  intervalMs: number;
  /** DeepSeek 预算上限（USD，同 db 跨轮次累计）；0=不限。 */
  budgetUsd: number;
  /** 外部停止信号（并行 pipeline 收尾用）；返回 true 则 watch 循环优雅退出。 */
  stop?: () => boolean;
}

interface KeepPage {
  url_hash: string;
  url: string | null;
  domain: string | null;
  title: string | null;
  text: string | null;
}

/** 把 flash 产出的 related_urls 相对链接解析成绝对 URL（相对 base 页 URL）。 */
function resolveRelated(rawUrl: string, base: string | null): string | null {
  const u = (rawUrl ?? '').trim();
  if (!u) return null;
  try {
    return base ? new URL(u, base).toString() : new URL(u).toString();
  } catch {
    return null;
  }
}

/** 查未抽取的 keep 页（is_asset∨is_discovery、有实质正文）。 */
export function selectKeepPages(db: DB, limit: number): KeepPage[] {
  return db
    .prepare(
      `SELECT p.url_hash AS url_hash, p.url AS url, p.domain AS domain, p.title AS title, p.text AS text
       FROM pages p
       JOIN v_keep_pages k ON k.url_hash = p.url_hash
       LEFT JOIN page_extractions e ON e.url_hash = p.url_hash
       WHERE p.status = 'ok'
         AND p.text_len >= ?
         AND e.url_hash IS NULL
       LIMIT ?`,
    )
    .all(MIN_BODY_CHARS, limit) as KeepPage[];
}

export async function runExtract(args: ExtractArgs, extractor: Extractor = flashExtractor()): Promise<{ done: number; failed: number }> {
  const db = new Database(args.db);
  applySchema(db);
  // 不管有没有预算上限都装账本：花费/Serper 次数始终落库（<=0 仅表示不限额）。
  const ledger = new BudgetLedger(db, args.budgetUsd);
  ledger.install();
  const registry = new EntityRegistry(db);
  registry.seed(loadEntitySeeds());
  const candidates = new CandidateStore(db);
  const keywords = new KeywordStore(db);
  let fedUrls = 0;
  let fedKeywords = 0;

  console.log(pc.bold(`\n=== extract (${extractor.model}) ===`));
  console.log(`实体注册表现有 ${registry.entityCount()} 条${args.watch ? ` | watch 每 ${args.intervalMs}ms` : ''}${ledger ? ` | ${ledger.describe()}` : ''}`);

  let done = 0;
  let failed = 0;
  // 抽取失败的页不落 page_extractions，会被 selectKeepPages 反复选中；
  // 进程内记住失败 hash，watch 模式下不再热循环重复调 LLM。
  const failedHashes = new Set<string>();

  // 单批：取一批未抽 keep 页 → flash 抽取 → 落库 + 回灌。返回本批处理页数。
  const processBatch = async (): Promise<number> => {
    const pages = selectKeepPages(db, args.limit).filter((p) => !failedHashes.has(p.url_hash));
    if (!pages.length) return 0;
    await runConcurrent(
      pages.map((p) => async () => {
        try {
          const ext = await extractor.extract(p);
          if (!ext) {
            failed++;
            failedHashes.add(p.url_hash);
            return;
          }
          const r = registry.saveExtraction(p.url_hash, ext, extractor.model, p.url, p.domain);
          done++;
          if (args.feedback) {
            // 线2出口B：本页有用外链 related_urls → 候选队列（kind=related）。
            const rel: CandidateInput[] = [];
            for (const ru of ext.related_urls) {
              const abs = resolveRelated(ru.url, p.url);
              if (abs) rel.push({ url: abs, kind: 'related', origin: p.url_hash });
            }
            // 聚合站列出的实例地址 → 也回灌候选队列，逐个抓取后成为正式资产。
            for (const ep of ext.aggregator?.listed_endpoints ?? []) {
              const abs = resolveRelated(ep, p.url);
              if (abs) rel.push({ url: abs, kind: 'related', origin: p.url_hash });
            }
            fedUrls += candidates.add(rel);
            // 线2出口A：本页首次新建的实体 → 搜索关键词队列（已知不重复）。
            const kws = keywordsForEntities(r.created).map((keyword) => ({ keyword }));
            fedKeywords += keywords.add(kws);
          }
          console.log(pc.dim(`  ✓ ${p.domain ?? p.url_hash}: +${r.entities} 实体 / +${r.instances} 实例`));
        } catch (e) {
          failed++;
          failedHashes.add(p.url_hash);
          console.error(pc.red(`  ✗ ${p.domain ?? p.url_hash}: ${(e as Error).message}`));
        }
      }),
      args.concurrency,
    );
    return pages.length;
  };

  // 常驻消费：抓取流水线持续产 keep 页时，本进程自动捡起来抽，四线并行长跑。
  await runWatchLoop({
    watch: args.watch,
    intervalMs: args.intervalMs,
    runOnce: processBatch,
    hasWork: (n) => n > 0,
    shouldStop: () => {
      if (args.stop?.()) return true;
      if (!ledger?.exceeded()) return false;
      console.log(pc.yellow(`  ⏹ 预算已花完（${ledger.describe()}），优雅收尾；同 db 续跑会接着累计`));
      return true;
    },
  });

  const t = tokenSnapshot();
  const cost = estimatedCostUsd();
  console.log(pc.bold(`\n--- extract 结果 ---`));
  console.log(`成功 ${done} | 失败/跳过 ${failed} | 实体注册表 ${registry.entityCount()} 条`);
  if (args.feedback) console.log(pc.dim(`回灌：related_urls 候选 +${fedUrls} 条 | 新实体关键词 +${fedKeywords} 条（待 search-expand / score-candidates 消费）`));
  console.log(pc.dim(`flash tokens in/out ${t.flashIn}/${t.flashOut} | 估算成本 $${cost.flash.toFixed(4)}${ledger ? ` | ${ledger.describe()}` : ''}`));
  ledger?.uninstall();
  db.close();
  return { done, failed };
}

export function parseExtractArgs(argv: string[]): ExtractArgs {
  const a: ExtractArgs = {
    db: settings.DB_PATH,
    limit: 500,
    concurrency: settings.LLM_CONCURRENCY,
    feedback: true,
    watch: false,
    intervalMs: 5000,
    budgetUsd: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--concurrency') a.concurrency = parseNonNegInt(argv[++i], '--concurrency');
    else if (t === '--no-feedback') a.feedback = false;
    else if (t === '--watch') a.watch = true;
    else if (t === '--interval') a.intervalMs = parseNonNegInt(argv[++i], '--interval');
    else if (t === '--budget') a.budgetUsd = parsePositiveFloat(argv[++i], '--budget');
  }
  if (a.limit < 1) throw new ArgError('--limit 必须大于 0');
  return a;
}

async function main(): Promise<void> {
  reexecWithProxychainsIfNeeded();
  await runExtract(parseExtractArgs(process.argv.slice(2)));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
