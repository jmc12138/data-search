import Database from 'better-sqlite3';
import { settings } from '../config.js';
import { urlHash } from '../core/normalize.js';
import type { Page } from '../core/models.js';
import { closeDatabase, openWritableDatabase, type SqliteDatabase as DB } from './database.js';
import { enqueuePublishEvent } from '../publication/outbox.js';

type Statement = Database.Statement<unknown[], unknown>;

export class SqliteStore {
  private db: DB;
  private readonly ownsDatabase: boolean;
  /** 预编译语句缓存：同一 SQL 只 prepare 一次（惰性，避免在 init() 建表前编译）。 */
  private readonly stmts = new Map<string, Statement>();

  constructor(dbPathOrDb: string | DB = settings.DB_PATH) {
    if (typeof dbPathOrDb === 'string') {
      this.db = openWritableDatabase(dbPathOrDb) as DB;
      this.ownsDatabase = true;
    } else {
      // 复用外部连接（focus-crawl：pages/links/frontier/labels 共用一个 handle）
      this.db = dbPathOrDb;
      this.ownsDatabase = false;
    }
  }

  /** 暴露底层连接给同进程的 FrontierStore / LabelRepository 复用（共享事务与 WAL）。 */
  get connection(): DB {
    return this.db;
  }

  init(): void {
    if (!this.db.open) throw new Error('database connection is closed');
  }

  private stmt(sql: string): Statement {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  hasFreshPage(hash: string, ttlHours: number): boolean {
    const row = this.stmt('SELECT status, fetched_at FROM pages WHERE url_hash = ?')
      .get(hash) as { status: string; fetched_at: string } | undefined;
    if (!row || row.status !== 'ok') return false;
    const ageMs = Date.now() - new Date(row.fetched_at).getTime();
    return ageMs <= ttlHours * 3600_000;
  }

  upsertPage(p: Page, normalizedUrl: string, domain: string, rawHtmlPath?: string): void {
    const hash = urlHash(normalizedUrl);
    this.stmt(
        `INSERT INTO pages (url_hash, url, normalized_url, domain, final_url, status, skip_reason,
                            http_status, content_type, raw_html_path, title, text, fetched_at, content_hash, fetch_count)
         VALUES (@url_hash, @url, @normalized_url, @domain, @final_url, @status, @skip_reason,
                 @http_status, @content_type, @raw_html_path, @title, @text, @fetched_at, @content_hash, 1)
         ON CONFLICT(url_hash) DO UPDATE SET
           fetch_count = fetch_count + 1,
           status = excluded.status,
           skip_reason = excluded.skip_reason,
           http_status = excluded.http_status,
           content_type = excluded.content_type,
           raw_html_path = excluded.raw_html_path,
           final_url = excluded.final_url,
           text = excluded.text,
           title = excluded.title,
           content_hash = excluded.content_hash,
           fetched_at = excluded.fetched_at`,
    )
      .run({
        url_hash: hash,
        url: p.url,
        normalized_url: normalizedUrl,
        domain,
        final_url: p.finalUrl ?? null,
        status: p.status,
        skip_reason: p.skipReason ?? null,
        http_status: p.httpStatus ?? null,
        content_type: p.contentType ?? null,
        raw_html_path: rawHtmlPath ?? null,
        title: p.title ?? null,
        text: p.text ?? null,
        fetched_at: p.fetchedAt,
        content_hash: p.contentHash || null,
      });
  }

  /** 用渲染后的正文/标题回写已有页面（title/text/content_hash/status/fetched_at），不动 raw_html_path 与 domain。 */
  updateRenderedPage(normalizedUrl: string, p: Page): void {
    const hash = urlHash(normalizedUrl);
    this.stmt(
        `UPDATE pages SET
           title = @title,
           text = @text,
           content_hash = @content_hash,
           final_url = COALESCE(@final_url, final_url),
           http_status = COALESCE(@http_status, http_status),
           status = @status,
           fetched_at = @fetched_at
         WHERE url_hash = @url_hash`,
    )
      .run({
        url_hash: hash,
        title: p.title ?? null,
        text: p.text ?? null,
        content_hash: p.contentHash || null,
        final_url: p.finalUrl ?? null,
        http_status: p.httpStatus ?? null,
        status: p.status,
        fetched_at: p.fetchedAt,
      });
  }

  /** 返回该页 url_hash（方便上游关联实体）。 */
  hashOf(normalizedUrl: string): string {
    return urlHash(normalizedUrl);
  }

  /** 批量取页面状态：返回 hash → status（不存在的 hash 不出现在结果里）。 */
  statusesOf(hashes: string[]): Map<string, string> {
    // 固定 500 个占位符走 stmt 缓存只 prepare 一次；不足的块用首个 hash 补齐（IN 重复值无影响）。
    const sql = `SELECT url_hash, status FROM pages WHERE url_hash IN (${Array(500).fill('?').join(',')})`;
    const out = new Map<string, string>();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      const padded = chunk.length === 500 ? chunk : [...chunk, ...Array(500 - chunk.length).fill(chunk[0])];
      const rows = this.stmt(sql).all(...padded) as Array<{ url_hash: string; status: string }>;
      for (const r of rows) out.set(r.url_hash, r.status);
    }
    return out;
  }

  /** 按 url_hash 取页面状态（不存在返回 undefined）。 */
  statusOf(hash: string): string | undefined {
    const row = this.stmt('SELECT status FROM pages WHERE url_hash = ?')
      .get(hash) as { status: string } | undefined;
    return row?.status;
  }

  /** 取已存页面的分类所需字段（focus-crawl 复用已抓页，不重复抓）。 */
  getPage(hash: string): { url: string; domain: string | null; title: string | null; text: string | null } | undefined {
    return this.stmt('SELECT url, domain, title, text FROM pages WHERE url_hash = ?')
      .get(hash) as { url: string; domain: string | null; title: string | null; text: string | null } | undefined;
  }

  /** 取某页的出链（focus-crawl 扩展 frontier 用）。 */
  outLinks(hash: string): Array<{ url: string; anchor: string }> {
    return this.stmt("SELECT to_url AS url, COALESCE(anchor,'') AS anchor FROM links WHERE from_url_hash = ?")
      .all(hash) as Array<{ url: string; anchor: string }>;
  }

  insertLinks(
    urlHash: string,
    links: Array<{ url: string; anchor: string; rel?: string; weight?: number }>,
  ): void {
    const del = this.stmt('DELETE FROM links WHERE from_url_hash = ?');
    const ins = this.stmt(
      `INSERT OR IGNORE INTO links (from_url_hash, to_url, anchor, rel, weight) VALUES (?, ?, ?, ?, ?)`,
    );
    const tx = this.db.transaction((rows: typeof links) => {
      del.run(urlHash);
      for (const l of rows) {
        ins.run(urlHash, l.url, (l.anchor ?? '').slice(0, 300), l.rel ?? null, l.weight ?? 0);
      }
      enqueuePublishEvent(this.db, 'page_bundle', urlHash);
    });
    tx(links);
  }

  pageStats(): { pages: number; ok: number; skipped: number; domains: number } {
    const pages = (this.stmt('SELECT COUNT(*) c FROM pages').get() as { c: number }).c;
    const ok = (
      this.stmt("SELECT COUNT(*) c FROM pages WHERE status='ok'").get() as { c: number }
    ).c;
    const skipped = (
      this.stmt("SELECT COUNT(*) c FROM pages WHERE status='skipped'").get() as { c: number }
    ).c;
    const domains = (
      this.stmt('SELECT COUNT(DISTINCT domain) c FROM pages WHERE domain IS NOT NULL').get() as {
        c: number;
      }
    ).c;
    return { pages, ok, skipped, domains };
  }

  close(): void {
    if (this.ownsDatabase) closeDatabase(this.db);
  }
}
