import Database from 'better-sqlite3';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { settings } from '../config.js';
import { urlHash } from '../normalize.js';
import type { Page, Entity } from '../models.js';
import type { Store } from './store.js';

type DB = InstanceType<typeof Database>;

const HERE = dirname(fileURLToPath(import.meta.url));
const nowIso = () => new Date().toISOString();

export interface DomainStat {
  domain: string;
  weight: number;
  entities_yielded: number;
  links_yielded: number;
  pages: number;
  inbound_links: number;
}

export class SqliteStore implements Store {
  private db: DB;

  constructor(dbPath: string = settings.DB_PATH) {
    mkdirSync(dirname(dbPath) || '.', { recursive: true });
    this.db = new Database(dbPath) as DB;
  }

  init(): void {
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    const schema = readFileSync(join(HERE, 'schema.sql'), 'utf8');
    this.db.exec(schema);
  }

  hasFreshPage(hash: string, ttlHours: number): boolean {
    const row = this.db
      .prepare('SELECT status, fetched_at FROM pages WHERE url_hash = ?')
      .get(hash) as { status: string; fetched_at: string } | undefined;
    if (!row || row.status !== 'ok') return false;
    const ageMs = Date.now() - new Date(row.fetched_at).getTime();
    return ageMs <= ttlHours * 3600_000;
  }

  upsertPage(p: Page, normalizedUrl: string, domain: string, rawHtmlPath?: string): void {
    const hash = urlHash(normalizedUrl);
    this.db
      .prepare(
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
    this.db
      .prepare(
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

  /** 按 url_hash 取页面状态（不存在返回 undefined）。 */
  statusOf(hash: string): string | undefined {
    const row = this.db
      .prepare('SELECT status FROM pages WHERE url_hash = ?')
      .get(hash) as { status: string } | undefined;
    return row?.status;
  }

  storeEntities(urlHash: string, entities: Entity[]): void {
    const del = this.db.prepare('DELETE FROM entities WHERE url_hash = ?');
    const ins = this.db.prepare(
      `INSERT INTO entities (url_hash, kind, name, canonical, aliases_json, business_canonical, attrs_json, relevance, evidence)
       VALUES (@url_hash, @kind, @name, @canonical, @aliases_json, @business_canonical, @attrs_json, @relevance, @evidence)`,
    );
    const tx = this.db.transaction((rows: Entity[]) => {
      del.run(urlHash);
      for (const e of rows) {
        ins.run({
          url_hash: urlHash,
          kind: e.kind,
          name: e.name,
          canonical: e.canonical,
          aliases_json: e.aliases ? JSON.stringify(e.aliases) : null,
          business_canonical: e.businessCanonical ?? null,
          attrs_json: e.attrs ? JSON.stringify(e.attrs) : null,
          relevance: e.relevance ?? null,
          evidence: e.evidence ?? null,
        });
      }
    });
    tx(entities);
  }

  upsertKeyTarget(urlHash: string, reason: string, score: number): void {
    this.db
      .prepare(
        `INSERT INTO key_targets (url_hash, reason, score) VALUES (?, ?, ?)
         ON CONFLICT(url_hash) DO UPDATE SET reason = excluded.reason, score = excluded.score`,
      )
      .run(urlHash, reason, score);
  }

  bumpDomain(
    domain: string,
    fields: { entities?: number; links?: number; pages?: number },
  ): void {
    this.db
      .prepare(
        `INSERT INTO domain_stats (domain, entities_yielded, links_yielded, pages, inbound_links, updated_at, weight)
         VALUES (@domain, @e, @l, @p, 0, @now, 0)
         ON CONFLICT(domain) DO UPDATE SET
           entities_yielded = entities_yielded + @e,
           links_yielded = links_yielded + @l,
           pages = pages + @p,
           updated_at = @now`,
      )
      .run({
        domain,
        e: fields.entities ?? 0,
        l: fields.links ?? 0,
        p: fields.pages ?? 0,
        now: nowIso(),
      });
  }

  insertLinks(
    urlHash: string,
    links: Array<{ url: string; anchor: string; rel?: string; weight?: number }>,
  ): void {
    const del = this.db.prepare('DELETE FROM links WHERE from_url_hash = ?');
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO links (from_url_hash, to_url, anchor, rel, weight) VALUES (?, ?, ?, ?, ?)`,
    );
    const tx = this.db.transaction((rows: typeof links) => {
      del.run(urlHash);
      for (const l of rows) {
        ins.run(urlHash, l.url, (l.anchor ?? '').slice(0, 300), l.rel ?? null, l.weight ?? 0);
      }
    });
    tx(links);
  }

  outboundLinksFromDomains(
    domains: string[],
    limit = 500,
  ): Array<{ url: string; anchor: string; fromDomain: string }> {
    if (!domains.length) return [];
    const placeholders = domains.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT l.to_url AS url, l.anchor, p.domain AS fromDomain
         FROM links l JOIN pages p ON p.url_hash = l.from_url_hash
         WHERE p.domain IN (${placeholders})
         LIMIT ?`,
      )
      .all(...domains, limit * 4) as Array<{ url: string; anchor: string | null; fromDomain: string }>;
    const seen = new Set<string>();
    const out: Array<{ url: string; anchor: string; fromDomain: string }> = [];
    for (const r of rows) {
      if (!r.url || !/^https?:\/\//i.test(r.url)) continue;
      // 只取外链(不同域)，去掉同站导航噪声
      let toDom = '';
      try {
        toDom = new URL(r.url).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        continue;
      }
      if (toDom === r.fromDomain) continue;
      const nu = r.url.split('#')[0];
      if (seen.has(nu)) continue;
      seen.add(nu);
      out.push({ url: nu, anchor: r.anchor ?? '', fromDomain: r.fromDomain });
      if (out.length >= limit) break;
    }
    return out;
  }

  entitiesByBusiness(): Map<string, Entity[]> {
    const rows = this.db
      .prepare(
        'SELECT url_hash, kind, name, canonical, aliases_json, business_canonical, attrs_json, relevance, evidence FROM entities',
      )
      .all() as Array<{
        url_hash: string;
        kind: Entity['kind'];
        name: string;
        canonical: string;
        aliases_json: string | null;
        business_canonical: string | null;
        attrs_json: string | null;
        relevance: number | null;
        evidence: string | null;
      }>;
    const map = new Map<string, Entity[]>();
    for (const r of rows) {
      const key = r.business_canonical ?? '(unclassified)';
      const ent: Entity = {
        kind: r.kind,
        name: r.name,
        canonical: r.canonical,
        aliases: r.aliases_json ? (JSON.parse(r.aliases_json) as string[]) : undefined,
        businessCanonical: r.business_canonical ?? undefined,
        attrs: r.attrs_json ? (JSON.parse(r.attrs_json) as Record<string, unknown>) : undefined,
        relevance: r.relevance ?? 0,
        evidence: r.evidence ?? undefined,
      };
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(ent);
    }
    return map;
  }

  pageStats(): { pages: number; ok: number; skipped: number; entities: number; domains: number } {
    const pages = (this.db.prepare('SELECT COUNT(*) c FROM pages').get() as { c: number }).c;
    const ok = (
      this.db.prepare("SELECT COUNT(*) c FROM pages WHERE status='ok'").get() as { c: number }
    ).c;
    const skipped = (
      this.db.prepare("SELECT COUNT(*) c FROM pages WHERE status='skipped'").get() as { c: number }
    ).c;
    const entities = (this.db.prepare('SELECT COUNT(*) c FROM entities').get() as { c: number }).c;
    const domains = (
      this.db.prepare('SELECT COUNT(DISTINCT domain) c FROM pages WHERE domain IS NOT NULL').get() as {
        c: number;
      }
    ).c;
    return { pages, ok, skipped, entities, domains };
  }

  /** 额外方法（不在 Store 接口）：按 (entities+links+pages+inbound) 粗排域名权重榜。 */
  domainStats(limit = 20): DomainStat[] {
    const rows = this.db
      .prepare(
        `SELECT domain, weight, entities_yielded, links_yielded, pages, inbound_links
         FROM domain_stats
         ORDER BY (entities_yielded*4 + links_yielded*2 + pages + inbound_links*2) DESC
         LIMIT ?`,
      )
      .all(limit) as DomainStat[];
    return rows;
  }

  /** 额外方法：列出抓取失败页(状态 skipped)。 */
  listSkipped(limit = 100): Array<{ url: string; skip_reason: string | null; fetched_at: string }> {
    return this.db
      .prepare(
        "SELECT url, skip_reason, fetched_at FROM pages WHERE status='skipped' ORDER BY fetched_at DESC LIMIT ?",
      )
      .all(limit) as Array<{ url: string; skip_reason: string | null; fetched_at: string }>;
  }

  close(): void {
    this.db.close();
  }
}
