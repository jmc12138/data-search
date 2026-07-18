import type Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { settings } from './config.js';
import { completeDeepseek, MODEL_FLASH, parseJsonLoose } from './llm.js';
import { stripFences } from './classification/prompt.js';
import { retrieveAndRank } from './search-agent.js';
import { runGithubEnrich } from './github/enrich.js';
import { runProtocolSummarize } from './protocol/summary.js';
import { runAggregatorSummarize } from './aggregator/summary.js';
import { collectDocs, rebuildFts, rebuildVec } from './search/store.js';

type DB = InstanceType<typeof Database>;

const EXPAND_SYSTEM = `你是搜索关键词扩展器。根据用户需求，扩展出可直接用于 Google 搜索的多样化关键词，覆盖需求里每一个具体目标（设备型号/软件名/网站/服务/协议/品牌），并为每个目标生成中英文、缩写与全称、常见组合查询（如 "X open source"、"X online list"、"X remote access"、"X public server"、"X 网口"）。适当补充同类替代品/竞品/上下游工具。
只输出 JSON（不要解释、不要 markdown）：{"keywords":["...","..."]}，建议 20-40 条，去重。`;

/** 用 DeepSeek(flash) 把自然语言需求扩展成一批 Google 搜索关键词。 */
export async function expandKeywords(question: string): Promise<{ keywords: string[]; costUsd: number }> {
  const res = await completeDeepseek(MODEL_FLASH, EXPAND_SYSTEM, [{ role: 'user', content: question }], 2048);
  const obj = parseJsonLoose(stripFences(res.text)) as { keywords?: unknown };
  const raw = Array.isArray(obj.keywords) ? obj.keywords : [];
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const k of raw) {
    if (typeof k !== 'string') continue;
    const t = k.trim();
    if (t && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase());
      keywords.push(t);
    }
  }
  return { keywords, costUsd: 0 };
}

export type JobStatus = 'pending' | 'expanding' | 'searching' | 'crawling' | 'enriching' | 'done' | 'error';

export function ensureJobTable(db: DB): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS crawl_jobs (
       job_id        TEXT PRIMARY KEY,
       question      TEXT NOT NULL,
       status        TEXT NOT NULL,
       keywords_json TEXT,
       kw_count      INTEGER DEFAULT 0,
       seed_count    INTEGER DEFAULT 0,
       expand_cost   REAL DEFAULT 0,
       log_path      TEXT,
       error         TEXT,
       created_at    TEXT,
       updated_at    TEXT,
       finished_at   TEXT
     )`,
  );
  // 进度基线列（旧库补列，幂等）：爬取阶段以 delta 估算实时进度。
  for (const col of ['pages_start INTEGER', 'ext_start INTEGER', 'crawl_target INTEGER', 'enrich_json TEXT']) {
    try {
      db.exec(`ALTER TABLE crawl_jobs ADD COLUMN ${col}`);
    } catch {
      /* 列已存在 */
    }
  }
}

/** 爬取阶段实时进度：抓取页数 / 目标，及抽取待办 backlog。基于 job 记录的基线做 delta。 */
export interface JobProgress {
  fetched: number;
  target: number;
  crawlPct: number;
  extracted: number;
  backlog: number;
  extractPct: number;
}

function countRows(db: DB, sql: string): number {
  try {
    return (db.prepare(sql).get() as { n: number }).n || 0;
  } catch {
    return 0;
  }
}

export function jobProgress(db: DB, jobId: string): JobProgress | null {
  ensureJobTable(db);
  const r = db
    .prepare('SELECT pages_start AS ps, ext_start AS es, crawl_target AS ct FROM crawl_jobs WHERE job_id = ?')
    .get(jobId) as { ps?: number; es?: number; ct?: number } | undefined;
  if (!r || r.ps == null || r.ct == null) return null;
  const pagesNow = countRows(db, `SELECT COUNT(*) AS n FROM pages`);
  const extNow = countRows(db, `SELECT COUNT(*) AS n FROM page_extractions`);
  const backlog = countRows(
    db,
    `SELECT COUNT(*) AS n FROM pages p
       JOIN v_keep_pages k ON k.url_hash = p.url_hash
       LEFT JOIN page_extractions e ON e.url_hash = p.url_hash
      WHERE p.status = 'ok' AND e.url_hash IS NULL`,
  );
  const target = r.ct || 1;
  const fetched = Math.max(0, pagesNow - (r.ps ?? 0));
  const extracted = Math.max(0, extNow - (r.es ?? 0));
  const extDenom = extracted + backlog;
  return {
    fetched,
    target,
    crawlPct: Math.min(1, fetched / target),
    extracted,
    backlog,
    extractPct: extDenom > 0 ? extracted / extDenom : 0,
  };
}

export interface JobRow {
  jobId: string;
  question: string;
  status: JobStatus;
  kwCount: number;
  seedCount: number;
  expandCost: number;
  error: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  enrichJson: string | null;
}

function setStatus(db: DB, jobId: string, status: JobStatus, extra: Record<string, unknown> = {}): void {
  const cols = ['status = @status', 'updated_at = @updated_at'];
  const params: Record<string, unknown> = { job_id: jobId, status, updated_at: new Date().toISOString() };
  for (const [k, v] of Object.entries(extra)) {
    cols.push(`${k} = @${k}`);
    params[k] = v;
  }
  db.prepare(`UPDATE crawl_jobs SET ${cols.join(', ')} WHERE job_id = @job_id`).run(params);
}

export function activeJob(db: DB): JobRow | null {
  ensureJobTable(db);
  const r = db
    .prepare(
      `SELECT job_id AS jobId, question, status, kw_count AS kwCount, seed_count AS seedCount,
              expand_cost AS expandCost, error, created_at AS createdAt, updated_at AS updatedAt,
              finished_at AS finishedAt, enrich_json AS enrichJson
       FROM crawl_jobs WHERE status IN ('pending','expanding','searching','crawling','enriching')
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get() as JobRow | undefined;
  return r ?? null;
}

export function listJobs(db: DB, limit = 20): JobRow[] {
  ensureJobTable(db);
  return db
    .prepare(
      `SELECT job_id AS jobId, question, status, kw_count AS kwCount, seed_count AS seedCount,
              expand_cost AS expandCost, error, created_at AS createdAt, updated_at AS updatedAt,
              finished_at AS finishedAt, enrich_json AS enrichJson
       FROM crawl_jobs ORDER BY created_at DESC LIMIT ?`,
    )
    .all(limit) as JobRow[];
}

export function jobLogTail(db: DB, jobId: string, maxBytes = 12000): string {
  ensureJobTable(db);
  const r = db.prepare('SELECT log_path FROM crawl_jobs WHERE job_id = ?').get(jobId) as { log_path?: string } | undefined;
  if (!r?.log_path || !existsSync(r.log_path)) return '';
  const buf = readFileSync(r.log_path);
  return buf.length > maxBytes ? buf.subarray(buf.length - maxBytes).toString('utf8') : buf.toString('utf8');
}

export interface StartJobOpts {
  dbPath: string;
  crawlPages?: number;
  budgetUsd?: number;
}

/**
 * 启动一次"问题 → agentic 扩词 → serper 检索 → 爬取入库"任务：
 * 扩词/检索在本进程内完成（写 job 进度），随后 spawn pipeline 子进程做爬取+分类+抽取。
 * 同一时刻只允许一个任务（避免压垮分类器）。返回 jobId。
 */
export async function startCrawlJob(db: DB, question: string, opts: StartJobOpts): Promise<string> {
  ensureJobTable(db);
  const existing = activeJob(db);
  if (existing) throw new Error(`已有任务在跑（${existing.status}）：${existing.question}`);

  const jobId = randomUUID().slice(0, 8);
  const now = new Date().toISOString();
  const jobDir = resolve(join('data', 'jobs', jobId));
  mkdirSync(jobDir, { recursive: true });
  mkdirSync(settings.LOG_DIR, { recursive: true });
  const logPath = join(settings.LOG_DIR, `crawl-job-${jobId}.log`);
  db.prepare(
    `INSERT INTO crawl_jobs (job_id, question, status, log_path, created_at, updated_at)
     VALUES (?,?,?,?,?,?)`,
  ).run(jobId, question, 'pending', logPath, now, now);

  // 异步跑，不阻塞 HTTP 响应。
  void driveJob(db, jobId, question, jobDir, logPath, opts).catch((e) => {
    try {
      setStatus(db, jobId, 'error', { error: String((e as Error).message).slice(0, 300), finished_at: new Date().toISOString() });
    } catch {
      /* ignore */
    }
  });
  return jobId;
}

async function driveJob(
  db: DB,
  jobId: string,
  question: string,
  jobDir: string,
  logPath: string,
  opts: StartJobOpts,
): Promise<void> {
  const log = createWriteStream(logPath, { flags: 'a' });
  const say = (s: string): void => {
    log.write(`[${new Date().toISOString()}] ${s}\n`);
  };

  // 1) LLM 扩词（DeepSeek flash）
  setStatus(db, jobId, 'expanding');
  say(`扩词中：${question}`);
  const exp = await expandKeywords(question);
  const keywords = exp.keywords;
  say(`扩词完成：${keywords.length} 条关键词，$${exp.costUsd.toFixed(4)}`);
  setStatus(db, jobId, 'searching', {
    keywords_json: JSON.stringify(keywords),
    kw_count: keywords.length,
    expand_cost: exp.costUsd,
  });
  if (!keywords.length) {
    setStatus(db, jobId, 'error', { error: '扩词得到 0 条关键词', finished_at: new Date().toISOString() });
    log.end();
    return;
  }

  // 2) serper 检索 → 种子 URL
  say('Serper 检索中…');
  const seeds = await retrieveAndRank(keywords);
  say(`检索得到 ${seeds.length} 个去重种子 URL`);
  const urlsFile = join(jobDir, 'urls.txt');
  writeFileSync(
    urlsFile,
    '# rank\turl\ttitle\n' +
      seeds.map((s, i) => `${i + 1}\t${s.url}\t${(s.title || '').replace(/\s+/g, ' ').slice(0, 120)}`).join('\n') +
      '\n',
    'utf8',
  );
  // 3) spawn pipeline 子进程：爬取 + 分类 + 抽取入库（同 budget20.db）。
  const crawlPages = opts.crawlPages ?? 200;
  // 记录爬取基线：进度条以「当前页数/抽取数 - 基线」估算本次任务进度。
  setStatus(db, jobId, 'crawling', {
    seed_count: seeds.length,
    pages_start: countRows(db, `SELECT COUNT(*) AS n FROM pages`),
    ext_start: countRows(db, `SELECT COUNT(*) AS n FROM page_extractions`),
    crawl_target: crawlPages,
  });
  if (!seeds.length) {
    setStatus(db, jobId, 'error', { error: '检索得到 0 个种子 URL', finished_at: new Date().toISOString() });
    log.end();
    return;
  }

  const budget = opts.budgetUsd ?? 2;
  const args = [
    'src/pipeline.ts',
    '--db',
    opts.dbPath,
    '--seeds',
    urlsFile,
    '--out',
    join(jobDir, 'focus'),
    '--parallel',
    '--max-rounds',
    '1',
    '--crawl-pages',
    String(crawlPages),
    '--budget',
    String(budget),
  ];
  say(`启动 pipeline：tsx ${args.join(' ')}`);
  const child = spawn('./node_modules/.bin/tsx', args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.on('close', (code) => {
    if (code !== 0) {
      setStatus(db, jobId, 'error', { error: `pipeline 退出码 ${code}`, finished_at: new Date().toISOString() });
      say(`pipeline 退出码 ${code}`);
      log.end();
      return;
    }
    say('pipeline 结束（成功）。新数据已入库，开始对新发现的软件/协议自动生成摘要…');
    // 爬取成功后自动富集（onlyMissing 只补新发现且尚无摘要的），再重建检索索引。
    void (async () => {
      try {
        setStatus(db, jobId, 'enriching');
        const ghConc = Number(process.env.GH_CONC) || 40;
        const prConc = Number(process.env.PR_CONC) || 60;
        const setEnrich = (phase: string, extra: Record<string, unknown>): void => {
          try {
            setStatus(db, jobId, 'enriching', { enrich_json: JSON.stringify({ phase, ...extra }) });
          } catch {
            /* ignore */
          }
        };
        say('自动 GitHub 摘要（新软件）…');
        const gh = await runGithubEnrich(db, {
          limit: 5000,
          onlyMissing: true,
          allowSearch: true,
          concurrency: ghConc,
          onProgress: (s) => {
            setEnrich('github', { processed: s.processed, ok: s.ok, noRepo: s.noRepo });
            if (s.processed % 20 === 0) say(`  gh 处理 ${s.processed} · GitHub ${s.ok} · 无仓库 ${s.noRepo}`);
          },
        });
        say(`GitHub 摘要完成：处理 ${gh.processed} · GitHub ${gh.ok} · 无仓库 ${gh.noRepo} · 失败 ${gh.errors}`);
        say('自动协议摘要（新协议）…');
        const pr = await runProtocolSummarize(db, {
          limit: 5000,
          onlyMissing: true,
          concurrency: prConc,
          onProgress: (s) => {
            setEnrich('protocol', { processed: s.processed, ok: s.ok });
            if (s.processed % 20 === 0) say(`  pr 处理 ${s.processed} · 成功 ${s.ok}`);
          },
        });
        say(`协议摘要完成：处理 ${pr.processed} · 成功 ${pr.ok} · 失败 ${pr.errors}`);
        say('自动聚合站摘要（新聚合站）…');
        const aggConc = Number(process.env.AGG_CONC) || 60;
        const agg = await runAggregatorSummarize(db, {
          limit: 5000,
          onlyMissing: true,
          concurrency: aggConc,
          onProgress: (s) => {
            setEnrich('aggregator', { processed: s.processed, ok: s.ok });
            if (s.processed % 20 === 0) say(`  agg 处理 ${s.processed} · 成功 ${s.ok}`);
          },
        });
        say(`聚合站摘要完成：处理 ${agg.processed} · 成功 ${agg.ok} · 失败 ${agg.errors}`);
        setEnrich('reindex', {});
        say('重建检索索引…');
        const docs = collectDocs(db);
        const fts = rebuildFts(db, docs);
        const vec = await rebuildVec(db, docs);
        say(`索引重建完成：FTS ${fts} · 向量 ${vec}。「搜索」页可直接检索新数据。`);
      } catch (e) {
        // 富集/重建失败不影响已入库数据，仍标记完成。
        say(`自动富集或重建索引出错（数据已入库，可稍后手动重建）：${(e as Error).message}`);
      } finally {
        setStatus(db, jobId, 'done', { finished_at: new Date().toISOString() });
        log.end();
      }
    })();
  });
  child.on('error', (e) => {
    setStatus(db, jobId, 'error', { error: e.message, finished_at: new Date().toISOString() });
    say(`spawn 失败：${e.message}`);
    log.end();
  });
}
