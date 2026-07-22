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
import { MIN_BODY_CHARS } from './runtime-constants.js';

/* ============================================================
 * 四线闭环一键编排，两种模式（config.PIPELINE.PARALLEL / --parallel / --serial）：
 * - 串行：focus-crawl → extract → search-expand → score-candidates 按轮轮转；
 * - 并行（默认）：crawl 常驻产出，extract / search-expand / score-candidates
 *   以 watch 常驻消费同时跑，抓取与 flash 抽取完全重叠，吞吐更高。
 * 直到 DeepSeek 预算花完或全链无活可干。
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
  /** true=四线并行（crawl 常驻 + 下游 watch 消费）；false=按轮串行。 */
  parallel: boolean;
}

interface QueueStats {
  frontierQueued: number;
  keywordsPending: number;
  candidatesPending: number;
  /** 已抓未抽的 keep 页数（extract 的待办）。 */
  extractPending: number;
}

function queueStats(dbPath: string): QueueStats {
  const db = new Database(dbPath);
  applySchema(db);
  const one = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  const s: QueueStats = {
    frontierQueued: one(`SELECT COUNT(*) AS n FROM crawl_frontier WHERE status = 'queued'`),
    keywordsPending: one(`SELECT COUNT(*) AS n FROM search_keywords WHERE status = 'pending'`),
    candidatesPending: one(`SELECT COUNT(*) AS n FROM url_candidates WHERE status = 'pending'`),
    // 与 selectKeepPages 的可选条件保持一致（text_len 下限），否则正文过短的 keep 页
    // 永远抽不到却一直计为待办，crawl 的 moreWork 等待会变成永久挂起。
    extractPending: one(
      `SELECT COUNT(*) AS n FROM pages p
       JOIN v_keep_pages k ON k.url_hash = p.url_hash
       LEFT JOIN page_extractions e ON e.url_hash = p.url_hash
       WHERE p.status = 'ok' AND p.text_len >= ${MIN_BODY_CHARS} AND e.url_hash IS NULL`,
    ),
  };
  db.close();
  return s;
}

/** 并行模式：crawl 常驻产出，三个下游 worker 以 watch 常驻消费，同进程同时跑。 */
async function runParallelPipeline(
  args: PipelineArgs,
  ledger: BudgetLedger,
  crawlArgs: FocusCrawlArgs,
): Promise<void> {
  const P = settings.PIPELINE;
  // 收尾信号：crawl 结束且下游队列排空后置 true，三个 watch 循环优雅退出。
  let draining = false;
  const stop = (): boolean => draining;

  // 线1 抓取：单次常驻（BGE/分类器只加载一次）；frontier 暂空时若下游还有待办
  // （会回灌 frontier）则原地等待，全链无活或预算花完才收工。
  // moreWork 查询做节流缓存：120 个 worker 共享一次 queueStats，不打爆 SQLite。
  let moreWorkCache = { at: 0, val: false };
  const moreWork = (): boolean => {
    if (Date.now() - moreWorkCache.at > P.DRAIN_CHECK_MS) {
      const s = queueStats(args.db);
      moreWorkCache = { at: Date.now(), val: s.keywordsPending > 0 || s.candidatesPending > 0 || s.extractPending > 0 };
    }
    return moreWorkCache.val;
  };
  const crawlTask = runFocusCrawl({
    ...crawlArgs,
    maxPages: args.maxRounds > 0 ? args.crawlPages * args.maxRounds : Number.MAX_SAFE_INTEGER,
    moreWork,
  });

  // 线2/3/4：watch 常驻消费，直到收尾信号或（extract）预算花完。
  const extractTask = runExtract({
    db: args.db,
    limit: args.extractLimit,
    concurrency: settings.LLM_CONCURRENCY,
    feedback: true,
    watch: true,
    intervalMs: P.WATCH_INTERVAL_MS,
    budgetUsd: args.budgetUsd,
    stop,
  });
  const searchTask = settings.SERPER_API_KEY
    ? runSearchExpand({
        db: args.db,
        limit: args.searchLimit,
        pages: settings.SERPER_PAGES,
        watch: true,
        intervalMs: P.WATCH_INTERVAL_MS,
        stop,
      })
    : Promise.resolve(null);
  const scoreTask = runScoreCandidates({
    db: args.db,
    limit: 200,
    threshold: settings.FRONTIER.ENQUEUE_THRESHOLD,
    watch: true,
    intervalMs: P.SCORE_INTERVAL_MS,
    stop,
  });

  // crawl 收尾后等下游队列排空（或预算花完）再发停止信号。
  await crawlTask;
  for (;;) {
    const s = queueStats(args.db);
    if (ledger.exceeded() || (s.keywordsPending === 0 && s.candidatesPending === 0 && s.extractPending === 0)) break;
    console.log(
      pc.dim(`…等下游排空：待抽 ${s.extractPending} | 待搜 ${s.keywordsPending} | 待打分 ${s.candidatesPending}`),
    );
    await sleep(P.DRAIN_CHECK_MS);
  }
  draining = true;
  await Promise.all([extractTask, searchTask, scoreTask]);
}

export async function runPipeline(args: PipelineArgs): Promise<void> {
  const db = new Database(args.db);
  applySchema(db);
  const ledger = new BudgetLedger(db, args.budgetUsd);

  // 记录本次 pipeline 启动时刻，供看板"本次抓取实时"视图定位起点。
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_runs (started_at TEXT NOT NULL)`);
  db.prepare(`INSERT INTO pipeline_runs (started_at) VALUES (?)`).run(new Date().toISOString());

  console.log(pc.bold(`\n=== pipeline（四线闭环编排，${args.parallel ? '并行' : '串行'}）===`));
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

  if (args.parallel) {
    await runParallelPipeline(args, ledger, crawlArgs);
    console.log(pc.bold(`\n=== pipeline 结束 | ${ledger.describe()} ===`));
    db.close();
    return;
  }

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
    crawlPages: settings.PIPELINE.CRAWL_PAGES_PER_ROUND,
    extractLimit: settings.PIPELINE.EXTRACT_BATCH,
    searchLimit: settings.PIPELINE.SEARCH_BATCH,
    maxRounds: 0,
    parallel: settings.PIPELINE.PARALLEL,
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
    else if (t === '--parallel') a.parallel = true;
    else if (t === '--serial') a.parallel = false;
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
