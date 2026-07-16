import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { harvestRate, type CrawlMetrics, type CrawlMode } from './metrics.js';
import type { FrontierSource } from '../frontier/frontier-store.js';

type DB = InstanceType<typeof Database>;
type Statement = ReturnType<DB['prepare']>;

/** 一次运行的元信息（指标之外的上下文），落库时与 CrawlMetrics 合并。 */
export interface RunMeta {
  startedAt: string;
  finishedAt: string;
  seeds: number;
  maxPages: number;
  note?: string;
}

/** crawl_runs 落库/读取后的行（指标 + 元信息，JSON 字段已解析）。 */
export interface CrawlRunRecord {
  runId: string;
  mode: CrawlMode;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  seeds: number;
  maxPages: number;
  fetched: number;
  ok: number;
  keep: number;
  asset: number;
  discovery: number;
  enqueued: number;
  blocked: number;
  skipped: number;
  harvestRate: number;
  keepBySource: Partial<Record<FrontierSource, number>>;
  byDepth: Record<number, { fetched: number; keep: number }>;
  note: string | null;
}

interface CrawlRunRow {
  run_id: string;
  mode: CrawlMode;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  seeds: number;
  max_pages: number;
  fetched: number;
  ok: number;
  keep: number;
  asset: number;
  discovery: number;
  enqueued: number;
  blocked: number;
  skipped: number;
  harvest_rate: number;
  keep_by_source_json: string | null;
  by_depth_json: string | null;
  note: string | null;
}

/**
 * crawl_runs 的读写封装（与 FrontierStore 一致：接一个已 applySchema 的 DB）。
 * 每轮 focus-crawl 结束调用 saveRun 落一行，report CLI 用 listRuns 读回。
 */
export class MetricsStore {
  private readonly insert: Statement;

  constructor(private readonly db: DB) {
    this.insert = db.prepare(
      `INSERT INTO crawl_runs
         (run_id, mode, started_at, finished_at, duration_ms, seeds, max_pages,
          fetched, ok, keep, asset, discovery, enqueued, blocked, skipped,
          harvest_rate, keep_by_source_json, by_depth_json, note)
       VALUES
         (@run_id, @mode, @started_at, @finished_at, @duration_ms, @seeds, @max_pages,
          @fetched, @ok, @keep, @asset, @discovery, @enqueued, @blocked, @skipped,
          @harvest_rate, @keep_by_source_json, @by_depth_json, @note)`,
    );
  }

  /** 落一行运行指标，返回 run_id。 */
  saveRun(metrics: CrawlMetrics, meta: RunMeta): string {
    const runId = randomUUID();
    const durationMs = Math.max(0, Date.parse(meta.finishedAt) - Date.parse(meta.startedAt));
    this.insert.run({
      run_id: runId,
      mode: metrics.mode,
      started_at: meta.startedAt,
      finished_at: meta.finishedAt,
      duration_ms: durationMs,
      seeds: meta.seeds,
      max_pages: meta.maxPages,
      fetched: metrics.fetched,
      ok: metrics.ok,
      keep: metrics.keep,
      asset: metrics.asset,
      discovery: metrics.discovery,
      enqueued: metrics.enqueued,
      blocked: metrics.blocked,
      skipped: metrics.saturationSkipped + metrics.errorSkipped,
      harvest_rate: harvestRate(metrics),
      keep_by_source_json: JSON.stringify(metrics.keepBySource ?? {}),
      by_depth_json: JSON.stringify(metrics.byDepth ?? {}),
      note: meta.note ?? null,
    });
    return runId;
  }

  /** 读回最近 limit 轮（按开始时间倒序）。 */
  listRuns(limit = 50): CrawlRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM crawl_runs ORDER BY started_at DESC LIMIT ?')
      .all(limit) as CrawlRunRow[];
    return rows.map(rowToRecord);
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) c FROM crawl_runs').get() as { c: number }).c;
  }
}

function rowToRecord(r: CrawlRunRow): CrawlRunRecord {
  return {
    runId: r.run_id,
    mode: r.mode,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationMs: r.duration_ms,
    seeds: r.seeds,
    maxPages: r.max_pages,
    fetched: r.fetched,
    ok: r.ok,
    keep: r.keep,
    asset: r.asset,
    discovery: r.discovery,
    enqueued: r.enqueued,
    blocked: r.blocked,
    skipped: r.skipped,
    harvestRate: r.harvest_rate,
    keepBySource: safeParse<Partial<Record<FrontierSource, number>>>(r.keep_by_source_json, {}),
    byDepth: safeParse<Record<number, { fetched: number; keep: number }>>(r.by_depth_json, {}),
    note: r.note,
  };
}

function safeParse<T>(json: string | null, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}
