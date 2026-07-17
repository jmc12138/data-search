import Database from 'better-sqlite3';
import { urlHash } from '../normalize.js';
import { settings } from '../config.js';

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
  private readonly domainTotalStmt: Statement;
  private readonly resetFetchingStmt: Statement;
  private knownStmt: Statement | null = null;
  private readonly dequeuePriority: Statement;
  private readonly dequeuePrioritySpread: Statement;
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
    // 域名分散出队：先取每个域的第 1 名、再取第 2 名…（域内仍按优先级），
    // 让同一批在飞请求落在尽量多的不同域上，避免全局并发堆在同域闸门（PER_DOMAIN_CONCURRENCY）前排队。
    this.dequeuePrioritySpread = db.prepare(
      `UPDATE crawl_frontier SET status = 'fetching', updated_at = @now
       WHERE url_hash IN (
         SELECT url_hash FROM (
           SELECT url_hash, priority, depth,
                  ROW_NUMBER() OVER (PARTITION BY domain ORDER BY priority DESC, depth ASC) AS dn
           FROM crawl_frontier WHERE status = 'queued')
         ORDER BY dn ASC, priority DESC, depth ASC LIMIT @n)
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
    this.domainTotalStmt = db.prepare('SELECT COUNT(*) c FROM crawl_frontier WHERE domain = ?');
    this.resetFetchingStmt = db.prepare(
      "UPDATE crawl_frontier SET status = 'queued', updated_at = @now WHERE status = 'fetching'",
    );
  }

  /** 把上一轮异常退出遗留的 fetching 行重置回 queued（启动时调用，卡死行可跨重启续跑），返回重置条数。 */
  resetStaleFetching(): number {
    return this.resetFetchingStmt.run({ now: new Date().toISOString() }).changes;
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
   * - 'priority'（默认，聚焦爬虫）：按优先级降序、深度升序；若开启
   *   FRONTIER.DEQUEUE_DOMAIN_SPREAD 则先按域分散再按优先级（同批尽量不同域）；
   * - 'fifo'（BFS 基线，A/B 对照）：按入队时间升序（先进先出）。
   */
  dequeue(n: number, order: 'priority' | 'fifo' = 'priority'): FrontierRow[] {
    const now = new Date().toISOString();
    const stmt =
      order === 'fifo'
        ? this.dequeueFifo
        : settings.FRONTIER.DEQUEUE_DOMAIN_SPREAD
          ? this.dequeuePrioritySpread
          : this.dequeuePriority;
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

  /** 某域在 frontier 的总行数（含 queued/done 等所有状态），用于入队侧同域硬上限。 */
  countForDomain(domain: string): number {
    return (this.domainTotalStmt.get(domain) as { c: number }).c;
  }

  has(normalizedUrl: string): boolean {
    return this.existsStmt.get(urlHash(normalizedUrl)) !== undefined;
  }

  /** 批量存在性查询：返回已在 frontier 里的 url_hash 集合。 */
  knownHashes(hashes: string[]): Set<string> {
    // 固定 500 个占位符只 prepare 一次；不足的块用首个 hash 补齐（IN 重复值无影响）。
    const stmt = (this.knownStmt ??= this.db.prepare(
      `SELECT url_hash FROM crawl_frontier WHERE url_hash IN (${Array(500).fill('?').join(',')})`,
    ));
    const out = new Set<string>();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      const padded = chunk.length === 500 ? chunk : [...chunk, ...Array(500 - chunk.length).fill(chunk[0])];
      const rows = stmt.all(...padded) as Array<{ url_hash: string }>;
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
