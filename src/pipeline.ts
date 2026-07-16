import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parsePositiveFloat, parseRequiredString } from './args.js';
import { BudgetLedger } from './llm/budget.js';
import { applySchema } from './storage/schema.js';
import { isMainModule } from './main-module.js';
import { reexecWithProxychainsIfNeeded } from './proxychains.js';
import { runFocusCrawl, type FocusCrawlArgs } from './crawl-focused.js';
import { runExtract } from './extract.js';
import { runSearchExpand } from './search-expand.js';
import { runScoreCandidates } from './score-candidates.js';
import { isLabelProvider, type LabelProvider } from './llm.js';
import { sleep } from './worker-loop.js';

/* ============================================================
 * 四线闭环一键编排：focus-crawl → extract → search-expand →
 * score-candidates 轮转，直到 DeepSeek 预算花完或全链无活可干。
 * 所有状态（frontier / 队列 / 花费账本）都在同一 SQLite，
 * 任意时刻中断后同命令重跑即断点续跑、预算接着累计。
 * ============================================================ */

export interface PipelineArgs {
  seeds: string;
  db: string;
  outDir: string;
  provider: LabelProvider;
  /** DeepSeek 预算上限（USD，跨轮次累计）；0=不限（此时跑到全链无活为止）。 */
  budgetUsd: number;
  /** 每轮 focus-crawl 抓取页数。 */
  crawlPages: number;
  /** 每轮 extract 页数上限。 */
  extractLimit: number;
  /** 每轮 search-expand 关键词数。 */
  searchLimit: number;
  /** 最多跑多少轮；0=不限。 */
  maxRounds: number;
}

interface QueueStats {
  frontierQueued: number;
  keywordsPending: number;
  candidatesPending: number;
}

function queueStats(dbPath: string): QueueStats {
  const db = new Database(dbPath);
  applySchema(db);
  const one = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  const s: QueueStats = {
    frontierQueued: one(`SELECT COUNT(*) AS n FROM crawl_frontier WHERE status = 'queued'`),
    keywordsPending: one(`SELECT COUNT(*) AS n FROM search_keywords WHERE status = 'pending'`),
    candidatesPending: one(`SELECT COUNT(*) AS n FROM url_candidates WHERE status = 'pending'`),
  };
  db.close();
  return s;
}

export async function runPipeline(args: PipelineArgs): Promise<void> {
  const db = new Database(args.db);
  applySchema(db);
  const ledger = new BudgetLedger(db, args.budgetUsd);

  console.log(pc.bold(`\n=== pipeline（四线闭环编排）===`));
  console.log(
    `db ${args.db} | 每轮抓 ${args.crawlPages} 页 / 抽 ${args.extractLimit} 页 / 搜 ${args.searchLimit} 词 | ${ledger.describe()}`,
  );

  const crawlArgs: FocusCrawlArgs = {
    seeds: args.seeds,
    db: args.db,
    maxPages: args.crawlPages,
    batch: 20,
    provider: args.provider,
    semantic: true,
    classify: true,
    robots: true,
    mode: 'focused',
    outDir: args.outDir,
    budgetUsd: args.budgetUsd,
  };

  for (let round = 1; args.maxRounds === 0 || round <= args.maxRounds; round++) {
    if (ledger.exceeded()) {
      console.log(pc.yellow(`\n⏹ 预算已花完（${ledger.describe()}），停止；同命令重跑可在加预算后续跑`));
      break;
    }
    console.log(pc.bold(`\n———— 第 ${round} 轮 ————（${ledger.describe()}）`));

    // 线1 抓取：worker 循环自带预算检查，达预算优雅收尾。
    const metrics = await runFocusCrawl(crawlArgs);
    const crawled = metrics.fetched;

    // 线2 抽取（DS 花费主力）：watch=false 单批，批间由本循环控制。
    if (!ledger.exceeded()) {
      await runExtract({
        db: args.db,
        limit: args.extractLimit,
        concurrency: settings.LLM_CONCURRENCY,
        feedback: true,
        watch: false,
        intervalMs: 5000,
        budgetUsd: args.budgetUsd,
      });
    }

    // 线3 搜索扩展（Serper 计独立额度，不在 DS 预算内）。
    if (settings.SERPER_API_KEY) {
      await runSearchExpand({
        db: args.db,
        limit: args.searchLimit,
        pages: settings.SERPER_PAGES,
        watch: false,
        intervalMs: 5000,
      });
    }

    // 线4 候选打分入队。
    await runScoreCandidates({
      db: args.db,
      limit: 200,
      threshold: settings.FRONTIER.ENQUEUE_THRESHOLD,
      watch: false,
      intervalMs: 3000,
    });

    const s = queueStats(args.db);
    console.log(
      pc.dim(
        `\n第 ${round} 轮完毕：抓 ${crawled} 页 | frontier 剩 ${s.frontierQueued} | 待搜关键词 ${s.keywordsPending} | 待打分候选 ${s.candidatesPending} | ${ledger.describe()}`,
      ),
    );
    if (crawled === 0 && s.frontierQueued === 0 && s.keywordsPending === 0 && s.candidatesPending === 0) {
      console.log(pc.yellow('⏹ 全链无活可干（frontier/关键词/候选均空），停止'));
      break;
    }
    await sleep(1000);
  }

  console.log(pc.bold(`\n=== pipeline 结束 | ${ledger.describe()} ===`));
  db.close();
}

export function parsePipelineArgs(argv: string[]): PipelineArgs {
  const a: PipelineArgs = {
    seeds: 'data/urls.txt',
    db: settings.DB_PATH,
    outDir: 'data/focus',
    provider: 'qwen4b',
    budgetUsd: 0,
    crawlPages: 100,
    extractLimit: 100,
    searchLimit: 20,
    maxRounds: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--seeds') a.seeds = parseRequiredString(argv[++i], '--seeds');
    else if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--out') a.outDir = parseRequiredString(argv[++i], '--out');
    else if (t === '--budget') a.budgetUsd = parsePositiveFloat(argv[++i], '--budget');
    else if (t === '--crawl-pages') a.crawlPages = parseNonNegInt(argv[++i], '--crawl-pages');
    else if (t === '--extract-limit') a.extractLimit = parseNonNegInt(argv[++i], '--extract-limit');
    else if (t === '--search-limit') a.searchLimit = parseNonNegInt(argv[++i], '--search-limit');
    else if (t === '--max-rounds') a.maxRounds = parseNonNegInt(argv[++i], '--max-rounds');
    else if (t === '--provider') {
      const v = parseRequiredString(argv[++i], '--provider');
      if (!isLabelProvider(v)) throw new ArgError(`--provider 必须是 glm-5.2、deepseek-pro 或 qwen4b，收到: ${v}`);
      a.provider = v;
    }
  }
  if (a.crawlPages < 1) throw new ArgError('--crawl-pages 必须大于 0');
  if (a.extractLimit < 1) throw new ArgError('--extract-limit 必须大于 0');
  if (a.searchLimit < 1) throw new ArgError('--search-limit 必须大于 0');
  return a;
}

async function main(): Promise<void> {
  reexecWithProxychainsIfNeeded();
  await runPipeline(parsePipelineArgs(process.argv.slice(2)));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
