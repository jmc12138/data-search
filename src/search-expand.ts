import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { applySchema } from './storage/schema.js';
import { isMainModule } from './main-module.js';
import { reexecWithProxychainsIfNeeded } from './proxychains.js';
import { runWatchLoop } from './worker-loop.js';
import { createRetriever } from './retriever/factory.js';
import type { Retriever } from './retriever/base.js';
import { KeywordStore, type KeywordRow } from './discovery/keyword-store.js';
import { CandidateStore, type CandidateInput } from './discovery/candidate-store.js';

type DB = InstanceType<typeof Database>;

export interface SearchExpandArgs {
  db: string;
  limit: number;
  pages: number;
  watch: boolean;
  intervalMs: number;
  /** 外部停止信号（并行 pipeline 收尾用）；返回 true 则 watch 循环优雅退出。 */
  stop?: () => boolean;
}

export interface SearchExpandResult {
  keywords: number;
  candidates: number;
}

/** 线3 单批：取待搜索关键词 → Serper → 结果 URL 入候选队列(kind=search)，关键词标 done。 */
export async function searchBatch(
  keywords: KeywordStore,
  candidates: CandidateStore,
  searcher: Retriever,
  rows: KeywordRow[],
  pages: number,
): Promise<SearchExpandResult> {
  let added = 0;
  for (const k of rows) {
    let hits;
    let pagesFetched = 0;
    try {
      hits = await searcher.search(k.keyword, { pages, onPagesFetched: (p) => (pagesFetched = p) });
    } catch (e) {
      console.error(pc.red(`  ✗ 搜索「${k.keyword}」失败: ${(e as Error).message}`));
      keywords.mark(k.keyword_norm, 'skipped', 0, pagesFetched);
      continue;
    }
    const cands: CandidateInput[] = hits
      .filter((h) => h.url)
      .map((h) => ({ url: h.url, kind: 'search' as const, origin: k.keyword_norm }));
    const n = candidates.add(cands);
    added += n;
    keywords.mark(k.keyword_norm, 'done', hits.length, pagesFetched);
    console.log(pc.dim(`  ✓ 「${k.keyword}」→ ${hits.length} 命中 / ${pagesFetched} 页 / +${n} 新候选`));
  }
  return { keywords: rows.length, candidates: added };
}

export async function runSearchExpand(
  args: SearchExpandArgs,
  searcher: Retriever = createRetriever(),
): Promise<SearchExpandResult> {
  const db = new Database(args.db);
  applySchema(db);
  const keywords = new KeywordStore(db);
  const candidates = new CandidateStore(db);

  console.log(pc.bold(`\n=== search-expand ===`));
  console.log(`每批 ${args.limit} 关键词 × ${args.pages} 页${args.watch ? ` | watch 每 ${args.intervalMs}ms` : ''}`);

  const total: SearchExpandResult = { keywords: 0, candidates: 0 };
  const runOnce = async (): Promise<SearchExpandResult> => {
    const rows = keywords.pending(args.limit);
    if (!rows.length) return { keywords: 0, candidates: 0 };
    const r = await searchBatch(keywords, candidates, searcher, rows, args.pages);
    total.keywords += r.keywords;
    total.candidates += r.candidates;
    return r;
  };

  await runWatchLoop({
    watch: args.watch,
    intervalMs: args.intervalMs,
    runOnce,
    hasWork: (r) => r.keywords > 0,
    shouldStop: args.stop,
  });

  const ks = keywords.stats();
  const cs = candidates.stats();
  console.log(pc.bold(`\n--- search-expand 结果 ---`));
  console.log(`本次搜索关键词 ${total.keywords} | 新增候选 ${total.candidates}`);
  console.log(pc.dim(`关键词队列 pending ${ks.pending} / done ${ks.done} | 候选 pending ${cs.pending}`));
  db.close();
  return total;
}

export function parseSearchExpandArgs(argv: string[]): SearchExpandArgs {
  const a: SearchExpandArgs = {
    db: settings.DB_PATH,
    limit: 20,
    pages: settings.SERPER_PAGES,
    watch: false,
    intervalMs: 5000,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--pages') a.pages = parseNonNegInt(argv[++i], '--pages');
    else if (t === '--watch') a.watch = true;
    else if (t === '--interval') a.intervalMs = parseNonNegInt(argv[++i], '--interval');
  }
  if (a.limit < 1) throw new ArgError('--limit 必须大于 0');
  if (a.pages < 1) throw new ArgError('--pages 必须大于 0');
  return a;
}

async function main(): Promise<void> {
  reexecWithProxychainsIfNeeded();
  if (!settings.SERPER_API_KEY) {
    console.error(pc.red('缺少 SERPER_API_KEY，无法搜索（线3）。在 .env 配置后重试。'));
    process.exit(1);
  }
  await runSearchExpand(parseSearchExpandArgs(process.argv.slice(2)));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
