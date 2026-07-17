import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parseRequiredString, parseUnitFloat } from './args.js';
import { applySchema } from './storage/schema.js';
import { isMainModule } from './main-module.js';
import { runWatchLoop } from './worker-loop.js';
import { normalizeUrl, urlHash, domainOf } from './normalize.js';
import { scoreDiscoveredUrl } from './frontier/scorer.js';
import { FrontierStore } from './frontier/frontier-store.js';
import { CandidateStore, type CandidateRow } from './discovery/candidate-store.js';

type DB = InstanceType<typeof Database>;

/** URL 打分器接口：规则版（默认）与将来 Qwen3-4B LoRA 版实现同一接口，线4 调度不变。 */
export interface UrlScorer {
  readonly name: string;
  score(url: string): number;
}

/** 规则打分器：URL/域名先验 + 词面相关度（无父页上下文）。 */
export function ruleUrlScorer(): UrlScorer {
  return {
    name: '规则(URL先验+词面)',
    score: (url: string) => scoreDiscoveredUrl({ url }),
  };
}

export interface ScoreCandidatesArgs {
  db: string;
  limit: number;
  threshold: number;
  watch: boolean;
  intervalMs: number;
  /** 外部停止信号（并行 pipeline 收尾用）；返回 true 则 watch 循环优雅退出。 */
  stop?: () => boolean;
}

export interface ScoreCandidatesResult {
  scored: number;
  enqueued: number;
  rejected: number;
}

/** 线4 单批：取待打分候选 → 打分 → 达标入 frontier(source=kind)，否则 rejected。 */
export function scoreBatch(
  db: DB,
  candidates: CandidateStore,
  frontier: FrontierStore,
  scorer: UrlScorer,
  threshold: number,
  limit: number,
): ScoreCandidatesResult {
  // 候选 URL 是否已抓过（在 pages 里）——已抓过的不再入队，避免重复抓。
  const fetchedStmt = db.prepare('SELECT 1 FROM pages WHERE url_hash = ? LIMIT 1');
  const alreadyFetched = (normalizedUrl: string): boolean =>
    fetchedStmt.get(urlHash(normalizedUrl)) !== undefined;
  const rows = candidates.pending(limit) as CandidateRow[];
  let enqueued = 0;
  let rejected = 0;
  // 整批写入放进一个事务：多条 enqueue/mark 合并提交，减少 fsync、保证批内原子。
  const commit = db.transaction((batch: CandidateRow[]) => {
    for (const c of batch) {
      const norm = normalizeUrl(c.url);
      const score = scorer.score(c.url);
      if (score >= threshold && !alreadyFetched(norm)) {
        frontier.enqueue([
          {
            url: c.url,
            normalizedUrl: norm,
            domain: domainOf(norm) || null,
            priority: score,
            depth: 0,
            source: c.kind, // 'search' | 'related'
            scores: { urlScore: score, kind: c.kind === 'search' ? 1 : 0 },
          },
        ]);
        candidates.mark(c.url_hash, 'enqueued', score);
        enqueued++;
      } else {
        candidates.mark(c.url_hash, 'rejected', score);
        rejected++;
      }
    }
  });
  commit(rows);
  return { scored: rows.length, enqueued, rejected };
}

export async function runScoreCandidates(
  args: ScoreCandidatesArgs,
  scorer: UrlScorer = ruleUrlScorer(),
): Promise<ScoreCandidatesResult> {
  const db = new Database(args.db);
  applySchema(db);
  const candidates = new CandidateStore(db);
  const frontier = new FrontierStore(db);

  console.log(pc.bold(`\n=== score-candidates (${scorer.name}) ===`));
  console.log(`打分阈值 ${args.threshold} | 批量 ${args.limit}${args.watch ? ` | watch 每 ${args.intervalMs}ms` : ''}`);

  const total: ScoreCandidatesResult = { scored: 0, enqueued: 0, rejected: 0 };
  const runOnce = (): ScoreCandidatesResult => {
    const r = scoreBatch(db, candidates, frontier, scorer, args.threshold, args.limit);
    total.scored += r.scored;
    total.enqueued += r.enqueued;
    total.rejected += r.rejected;
    if (r.scored) {
      console.log(pc.dim(`  打分 ${r.scored} → 入队 ${r.enqueued} / 淘汰 ${r.rejected}`));
    }
    return r;
  };

  // 常驻消费：没有新候选时空转等待，供四线并行长跑。
  await runWatchLoop({
    watch: args.watch,
    intervalMs: args.intervalMs,
    runOnce,
    hasWork: (r) => r.scored > 0,
    shouldStop: args.stop,
  });

  const s = candidates.stats();
  console.log(pc.bold(`\n--- score-candidates 结果 ---`));
  console.log(`本次打分 ${total.scored} | 入队 ${total.enqueued} | 淘汰 ${total.rejected}`);
  console.log(pc.dim(`候选队列 pending ${s.pending} / enqueued ${s.enqueued} / rejected ${s.rejected}`));
  db.close();
  return total;
}

export function parseScoreCandidatesArgs(argv: string[]): ScoreCandidatesArgs {
  const a: ScoreCandidatesArgs = {
    db: settings.DB_PATH,
    limit: 200,
    threshold: settings.FRONTIER.ENQUEUE_THRESHOLD,
    watch: false,
    intervalMs: 3000,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--threshold') a.threshold = parseUnitFloat(argv[++i], '--threshold');
    else if (t === '--watch') a.watch = true;
    else if (t === '--interval') a.intervalMs = parseNonNegInt(argv[++i], '--interval');
  }
  if (a.limit < 1) throw new ArgError('--limit 必须大于 0');
  return a;
}

async function main(): Promise<void> {
  await runScoreCandidates(parseScoreCandidatesArgs(process.argv.slice(2)));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
