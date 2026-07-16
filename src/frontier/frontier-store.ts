import Database from 'better-sqlite3';
import { urlHash } from '../normalize.js';

type DB = InstanceType<typeof Database>;
type Statement = ReturnType<DB['prepare']>;

export type FrontierSource = 'seed' | 'outlink' | 'directory' | 'survey' | 'search' | 'related';
export type FrontierStatus = 'queued' | 'fetching' | 'done' | 'skipped' | 'blocked';

export interface FrontierEntry {
  url: string;
  normalizedUrl: string;
  domain: string | null;
  priority: number;
  depth: number;
  tunnelHops?: number;
  source: FrontierSource;
  parentHash?: string | null;
  scores?: Record<string, number> | null;
}

export interface FrontierRow {
  url_hash: string;
  url: string;
  domain: string | null;
  priority: number;
  depth: number;
  tunnel_hops: number;
  source: FrontierSource;
  parent_hash: string | null;
  status: FrontierStatus;
  score_json: string | null;
  enqueued_at: string | null;
}

export interface FrontierStats {
  queued: number;
  fetching: number;
  done: number;
  skipped: number;
  blocked: number;
  total: number;
}

/**
 * crawl_frontier 的读写封装（与 LabelRepository 一致：接一个已 applySchema 的 DB）。
 * 入队按 url_hash 幂等：已存在则只在新优先级更高时抬升，绝不把已处理页打回 queued。
 */
export class FrontierStore {
  private readonly insert: Statement;
  private readonly bump: Statement;
  private readonly markStmt: Statement;
  private readonly existsStmt: Statement;
  private readonly domainCountStmt: Statement;
  private readonly dequeuePriority: Statement;
  private readonly dequeueFifo: Statement;

  constructor(private readonly db: DB) {
    this.insert = db.prepare(
      `INSERT INTO crawl_frontier
         (url_hash, url, domain, priority, depth, tunnel_hops, source, parent_hash, status, score_json, enqueued_at, updated_at)
       VALUES (@url_hash, @url, @domain, @priority, @depth, @tunnel_hops, @source, @parent_hash, 'queued', @score_json, @now, @now)
       ON CONFLICT(url_hash) DO NOTHING`,
    );
    // 单条原子 UPDATE…RETURNING：多进程同时 dequeue 也不会取到同一批行。
    this.dequeuePriority = db.prepare(
      `UPDATE crawl_frontier SET status = 'fetching', updated_at = @now
       WHERE url_hash IN (
         SELECT url_hash FROM crawl_frontier WHERE status = 'queued'
         ORDER BY priority DESC, depth ASC LIMIT @n)
       RETURNING *`,
    );
    this.dequeueFifo = db.prepare(
      `UPDATE crawl_frontier SET status = 'fetching', updated_at = @now
       WHERE url_hash IN (
         SELECT url_hash FROM crawl_frontier WHERE status = 'queued'
         ORDER BY enqueued_at ASC, depth ASC LIMIT @n)
       RETURNING *`,
    );
    this.bump = db.prepare(
      `UPDATE crawl_frontier SET priority = MAX(priority, @priority), updated_at = @now
       WHERE url_hash = @url_hash`,
    );
    this.markStmt = db.prepare(
      `UPDATE crawl_frontier SET status = @status, updated_at = @now WHERE url_hash = @url_hash`,
    );
    this.existsStmt = db.prepare('SELECT status FROM crawl_frontier WHERE url_hash = ?');
    this.domainCountStmt = db.prepare(
      "SELECT COUNT(*) c FROM crawl_frontier WHERE domain = ? AND status = 'done'",
    );
  }

  /** 入队一批候选，返回真正新增（此前不在队里）的条数。 */
  enqueue(entries: FrontierEntry[]): number {
    const now = new Date().toISOString();
    let added = 0;
    const tx = this.db.transaction((rows: FrontierEntry[]) => {
      for (const e of rows) {
        const hash = urlHash(e.normalizedUrl);
        // 新行一条 INSERT 搞定；已存在（changes=0）才补一条抬升优先级的 UPDATE。
        const info = this.insert.run({
          url_hash: hash,
          url: e.url,
          domain: e.domain ?? null,
          priority: e.priority,
          depth: e.depth,
          tunnel_hops: e.tunnelHops ?? 0,
          source: e.source,
          parent_hash: e.parentHash ?? null,
          score_json: e.scores ? JSON.stringify(e.scores) : null,
          now,
        });
        if (info.changes > 0) added++;
        else this.bump.run({ url_hash: hash, priority: e.priority, now });
      }
    });
    tx(entries);
    return added;
  }

  /**
   * 取 n 条 queued，原子置为 fetching 后返回。
   * - 'priority'（默认，聚焦爬虫）：按优先级降序、深度升序；
   * - 'fifo'（BFS 基线，A/B 对照）：按入队时间升序（先进先出）。
   */
  dequeue(n: number, order: 'priority' | 'fifo' = 'priority'): FrontierRow[] {
    const now = new Date().toISOString();
    const stmt = order === 'fifo' ? this.dequeueFifo : this.dequeuePriority;
    const rows = stmt.all({ now, n }) as FrontierRow[];
    // RETURNING 的行序不保证与子查询排序一致，按出队序重排。
    return order === 'fifo'
      ? rows.sort((a, b) => (a.enqueued_at ?? '').localeCompare(b.enqueued_at ?? '') || a.depth - b.depth)
      : rows.sort((a, b) => b.priority - a.priority || a.depth - b.depth);
  }

  mark(urlHashValue: string, status: FrontierStatus): void {
    this.markStmt.run({ url_hash: urlHashValue, status, now: new Date().toISOString() });
  }

  /** 某域已抓完成的页数，用于同域饱和度控制。 */
  doneCountForDomain(domain: string): number {
    return (this.domainCountStmt.get(domain) as { c: number }).c;
  }

  has(normalizedUrl: string): boolean {
    return this.existsStmt.get(urlHash(normalizedUrl)) !== undefined;
  }

  /** 批量存在性查询：返回已在 frontier 里的 url_hash 集合。 */
  knownHashes(hashes: string[]): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT url_hash FROM crawl_frontier WHERE url_hash IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Array<{ url_hash: string }>;
      for (const r of rows) out.add(r.url_hash);
    }
    return out;
  }

  stats(): FrontierStats {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) c FROM crawl_frontier GROUP BY status')
      .all() as Array<{ status: FrontierStatus; c: number }>;
    const out: FrontierStats = { queued: 0, fetching: 0, done: 0, skipped: 0, blocked: 0, total: 0 };
    for (const r of rows) {
      out[r.status] = r.c;
      out.total += r.c;
    }
    return out;
  }
}
