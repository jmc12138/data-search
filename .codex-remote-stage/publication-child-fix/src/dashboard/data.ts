import { FrontierStore, type FrontierStats, type FrontierSource } from '../frontier/frontier-store.js';
import { MetricsStore, type CrawlRunRecord } from '../crawl/metrics-store.js';
import { SERPER_FILTER_CONDITION, tableExists as sharedTableExists, getCostSummary } from './shared.js';

import type { SqliteDatabase as DB } from '../storage/database.js';

// ─── Interfaces ────────────────────────────────────────────────────

export interface PageTotals {
  total: number;
  ok: number;
  keep: number;
  extractionBacklog: number;
}

export interface ExtractionSummary {
  total: number;
  relevantAbove: number;
  relevantBelow: number;
  minRelevance: number;
  byClass: Array<{ pageClass: string; count: number }>;
}

export interface SoftwareSummary {
  total: number;
  needsReview: number;
  withRepo: number;
  byCategory: Array<{ category: string; count: number }>;
}
export interface SoftwareRow {
  canonical: string;
  category: string | null;
  repoUrl: string | null;
  homepage: string | null;
  vendor: string | null;
  license: string | null;
  lang: string | null;
  mentionCount: number;
  instanceCount: number;
  needsReview: number;
  hasSummary: number;
  hasNetworkPort: number | null;
}

export interface ProtocolSummary {
  total: number;
  byCategory: Array<{ category: string; count: number }>;
}
export interface ProtocolRow {
  canonical: string;
  category: string | null;
  mentionCount: number;
}

export interface HardwareSummary {
  total: number;
  byCategory: Array<{ category: string; count: number }>;
}
export interface HardwareRow {
  canonical: string;
  category: string | null;
  vendor: string | null;
  homepage: string | null;
  mentionCount: number;
}

export interface DomainFacetRow {
  domainId: string;
  nameZh: string;
  parentId: string | null;
  software: number;
  protocol: number;
  hardware: number;
  total: number;
}

export interface AssetSummary {
  total: number;
  online: number;
  offline: number;
  unknown: number;
  withPort: number;
  withIp: number;
  bySoftware: Array<{ software: string; count: number }>;
}
export interface AssetRow {
  software: string | null;
  url: string | null;
  host: string | null;
  port: number | null;
  ip: string | null;
  version: string | null;
  operator: string | null;
  location: string | null;
  access: string | null;
  onlineStatus: string | null;
  updatedAt: string | null;
}

export interface AggregatorSummary {
  total: number;
  byType: Array<{ aggType: string; count: number }>;
}
export interface AggregatorRow {
  url: string | null;
  domain: string | null;
  aggType: string | null;
  listedCount: number;
  listsSoftware: string | null;
  updatedAt: string | null;
  hasSummary: number;
}

export interface CostSummary {
  llmUsd: number;
  llmCalls: number;
  tokensIn: number;
  tokensOut: number;
  serperCalls: number;
}

export interface DashboardSnapshot {
  generatedAt: string;
  costs: CostSummary;
  frontier: FrontierStats;
  frontierBySource: Array<{ source: FrontierSource; count: number }>;
  pages: PageTotals;
  extraction: ExtractionSummary;
  software: SoftwareSummary;
  protocols: ProtocolSummary;
  hardware: HardwareSummary;
  assets: AssetSummary;
  aggregators: AggregatorSummary;
  domainFacet: DomainFacetRow[];
  softwareList: SoftwareRow[];
  protocolList: ProtocolRow[];
  hardwareList: HardwareRow[];
  assetList: AssetRow[];
  aggregatorList: AggregatorRow[];
  runs: CrawlRunRecord[];
  keywords: KeywordStats;
}

export interface KeywordStats {
  total: number;
  done: number;
  pending: number;
  skipped: number;
  pagesFetched: number;
  maxPages: number;
  fullyPaged: number;
}

// ─── Repository base ───────────────────────────────────────────────

type Stmt = { get: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown };

abstract class BaseRepo {
  protected readonly cache = new Map<string, Stmt>();
  constructor(protected readonly db: DB) {}

  protected prepare(key: string, sql: string): Stmt {
    let s = this.cache.get(key);
    if (!s) {
      s = this.db.prepare(sql) as Stmt;
      this.cache.set(key, s);
    }
    return s;
  }

  protected tableExists(name: string): boolean {
    return sharedTableExists(this.db, name);
  }
}

// ─── Cost repository ───────────────────────────────────────────────

class CostRepo extends BaseRepo {
  summary(): CostSummary {
    return getCostSummary(this.db);
  }
}

// ─── Keyword repository ────────────────────────────────────────────

class KeywordRepo extends BaseRepo {
  stats(): KeywordStats {
    const has = this.prepare('kw_exists', "SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='search_keywords'").get() as { c: number };
    if (!has.c) return { total: 0, done: 0, pending: 0, skipped: 0, pagesFetched: 0, maxPages: 0, fullyPaged: 0 };
    const cols = (this.db.prepare('PRAGMA table_info(search_keywords)').all() as Array<{ name: string }>).map((r) => r.name);
    const hasPages = cols.includes('pages_fetched');
    const byStatus = this.prepare('kw_by_status', 'SELECT status, COUNT(*) c FROM search_keywords GROUP BY status').all() as Array<{ status: string; c: number }>;
    const pick = (s: string): number => byStatus.find((r) => r.status === s)?.c ?? 0;
    const total = byStatus.reduce((a, r) => a + r.c, 0);
    let pagesFetched = 0, maxPages = 0, fullyPaged = 0;
    if (hasPages) {
      const p = this.prepare('kw_pages', 'SELECT COALESCE(SUM(pages_fetched),0) psum, COALESCE(MAX(pages_fetched),0) mx, SUM(CASE WHEN pages_fetched>=10 THEN 1 ELSE 0 END) fp FROM search_keywords').get() as { psum: number; mx: number; fp: number };
      pagesFetched = p.psum; maxPages = p.mx; fullyPaged = p.fp;
    }
    return { total, done: pick('done'), pending: pick('pending'), skipped: pick('skipped'), pagesFetched, maxPages, fullyPaged };
  }
}

// ─── Page repository ───────────────────────────────────────────────

class PageRepo extends BaseRepo {
  totals(): PageTotals {
    const total = (this.prepare('pg_total', 'SELECT COUNT(*) c FROM pages').get() as { c: number }).c;
    const ok = (this.prepare('pg_ok', "SELECT COUNT(*) c FROM pages WHERE status = 'ok'").get() as { c: number }).c;
    const keep = (this.prepare('pg_keep',
      `SELECT COUNT(*) c FROM pages p JOIN v_keep_pages k ON k.url_hash = p.url_hash WHERE p.status = 'ok'`,
    ).get() as { c: number }).c;
    const extractionBacklog = (this.prepare('pg_backlog',
      `SELECT COUNT(*) c FROM pages p JOIN v_keep_pages k ON k.url_hash = p.url_hash
       LEFT JOIN page_extractions e ON e.url_hash = p.url_hash WHERE p.status = 'ok' AND e.url_hash IS NULL`,
    ).get() as { c: number }).c;
    return { total, ok, keep, extractionBacklog };
  }
}

// ─── Extraction repository ─────────────────────────────────────────

class ExtractionRepo extends BaseRepo {
  summary(minRelevance: number): ExtractionSummary {
    const total = (this.prepare('ex_total', 'SELECT COUNT(*) c FROM page_extractions').get() as { c: number }).c;
    const relevantAbove = (this.prepare('ex_above', 'SELECT COUNT(*) c FROM page_extractions WHERE relevance >= ?').get(minRelevance) as { c: number }).c;
    const relevantBelow = (this.prepare('ex_below', 'SELECT COUNT(*) c FROM page_extractions WHERE relevance IS NOT NULL AND relevance < ?').get(minRelevance) as { c: number }).c;
    const byClass = this.prepare('ex_class',
      "SELECT COALESCE(page_class,'?') pageClass, COUNT(*) count FROM page_extractions GROUP BY page_class ORDER BY count DESC",
    ).all() as Array<{ pageClass: string; count: number }>;
    return { total, relevantAbove, relevantBelow, minRelevance, byClass };
  }
}

// ─── Software repository ───────────────────────────────────────────

class SoftwareRepo extends BaseRepo {
  private _hasGithubRepos?: boolean;

  private hasGithubRepos(): boolean {
    if (this._hasGithubRepos === undefined) this._hasGithubRepos = this.tableExists('github_repos');
    return this._hasGithubRepos;
  }

  private softwareSelectSql(where: string): string {
    if (!this.hasGithubRepos()) {
      return `SELECT canonical, category, repo_url AS repoUrl, homepage, vendor_or_org AS vendor,
              license, lang, mention_count AS mentionCount, instance_count AS instanceCount,
              needs_review AS needsReview, 0 AS hasSummary, NULL AS hasNetworkPort
       FROM entities e WHERE ${where}`;
    }
    return `SELECT e.canonical,
            COALESCE(NULLIF(g.category,''), e.category) AS category,
            COALESCE(NULLIF(g.repo_url,''), e.repo_url) AS repoUrl,
            COALESCE(NULLIF(g.homepage,''), e.homepage) AS homepage,
            COALESCE(NULLIF(g.vendor,''), e.vendor_or_org) AS vendor,
            COALESCE(NULLIF(g.license,''), e.license) AS license,
            COALESCE(NULLIF(g.language,''), e.lang) AS lang,
            e.mention_count AS mentionCount, e.instance_count AS instanceCount,
            e.needs_review AS needsReview,
            COALESCE(g.ok, 0) AS hasSummary,
            g.has_network_port AS hasNetworkPort
       FROM entities e
       LEFT JOIN (
         SELECT entity_id, repo_url, homepage, vendor, license, language, category, has_network_port,
                (status='ok') AS ok
         FROM github_repos
       ) g ON g.entity_id = e.entity_id
       WHERE ${where}`;
  }

  summary(): SoftwareSummary {
    const total = (this.prepare('sw_total', "SELECT COUNT(*) c FROM entities WHERE kind='software'").get() as { c: number }).c;
    const needsReview = (this.prepare('sw_review', "SELECT COUNT(*) c FROM entities WHERE kind='software' AND needs_review=1").get() as { c: number }).c;
    const withRepo = (this.db.prepare(
      `SELECT COUNT(*) c FROM (${this.softwareSelectSql(`e.kind='software'`)}) WHERE repoUrl IS NOT NULL AND repoUrl<>''`,
    ).get() as { c: number }).c;
    const byCategory = this.prepare('sw_cat',
      "SELECT COALESCE(category,'其他') category, COUNT(*) count FROM entities WHERE kind='software' GROUP BY COALESCE(category,'其他') ORDER BY count DESC",
    ).all() as Array<{ category: string; count: number }>;
    return { total, needsReview, withRepo, byCategory };
  }

  list(limit: number): SoftwareRow[] {
    const lim = limit > 0 ? ' LIMIT ?' : '';
    const sql = `${this.softwareSelectSql(`e.kind='software'`)} ORDER BY e.mention_count DESC, e.instance_count DESC${lim}`;
    const stmt = this.db.prepare(sql);
    return (lim ? stmt.all(limit) : stmt.all()) as SoftwareRow[];
  }

  page(opts: { offset: number; limit: number; q?: string; domain?: string; port?: string }): { rows: SoftwareRow[]; total: number } {
    const q = (opts.q ?? '').trim();
    const dom = domainFilterClause(opts.domain);
    const prt = this.portFilterClause(opts.port);
    let where = q ? `e.kind='software' AND (e.canonical LIKE ? OR e.vendor_or_org LIKE ?)` : `e.kind='software'`;
    where += dom.clause + prt.clause;
    const params: Array<string | number> = q ? [`%${q}%`, `%${q}%`] : [];
    params.push(...dom.params, ...prt.params);
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM entities e WHERE ${where}`).get(...params) as { c: number }).c;
    const rows = this.db.prepare(
      `${this.softwareSelectSql(where)} ORDER BY e.mention_count DESC, e.instance_count DESC LIMIT ? OFFSET ?`,
    ).all(...params, opts.limit, opts.offset) as SoftwareRow[];
    return { rows, total };
  }

  private portFilterClause(port: string | undefined): { clause: string; params: number[] } {
    const p = (port ?? '').trim();
    if (!p || p === 'all' || !this.hasGithubRepos()) return { clause: '', params: [] };
    const v = p === '1' ? 1 : p === '0' ? 0 : null;
    if (v === null) return { clause: '', params: [] };
    return {
      clause: ` AND EXISTS(SELECT 1 FROM github_repos r WHERE r.entity_id=e.entity_id AND r.status='ok' AND r.has_network_port=?)`,
      params: [v],
    };
  }
}

// ─── Protocol repository ───────────────────────────────────────────

class ProtocolRepo extends BaseRepo {
  summary(): ProtocolSummary {
    const total = (this.prepare('pr_total', "SELECT COUNT(*) c FROM entities WHERE kind='protocol'").get() as { c: number }).c;
    const byCategory = this.prepare('pr_cat',
      "SELECT COALESCE(category,'其他') category, COUNT(*) count FROM entities WHERE kind='protocol' GROUP BY COALESCE(category,'其他') ORDER BY count DESC",
    ).all() as Array<{ category: string; count: number }>;
    return { total, byCategory };
  }

  list(limit: number): ProtocolRow[] {
    if (limit > 0) {
      const stmt = this.prepare('pr_list_lim',
        `SELECT canonical, category, mention_count AS mentionCount FROM entities WHERE kind='protocol' ORDER BY mention_count DESC LIMIT ?`,
      );
      return stmt.all(limit) as ProtocolRow[];
    }
    const stmt = this.prepare('pr_list_all',
      `SELECT canonical, category, mention_count AS mentionCount FROM entities WHERE kind='protocol' ORDER BY mention_count DESC`,
    );
    return stmt.all() as ProtocolRow[];
  }

  page(opts: { offset: number; limit: number; q?: string; domain?: string }): { rows: ProtocolRow[]; total: number } {
    const q = (opts.q ?? '').trim();
    const dom = domainFilterClause(opts.domain);
    let where = q ? `e.kind='protocol' AND e.canonical LIKE ?` : `e.kind='protocol'`;
    where += dom.clause;
    const params: Array<string | number> = q ? [`%${q}%`] : [];
    params.push(...dom.params);
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM entities e WHERE ${where}`).get(...params) as { c: number }).c;
    const rows = this.db.prepare(
      `SELECT e.canonical, e.category, e.mention_count AS mentionCount FROM entities e WHERE ${where} ORDER BY e.mention_count DESC LIMIT ? OFFSET ?`,
    ).all(...params, opts.limit, opts.offset) as ProtocolRow[];
    return { rows, total };
  }
}

// ─── Hardware repository ───────────────────────────────────────────

class HardwareRepo extends BaseRepo {
  summary(): HardwareSummary {
    const total = (this.prepare('hw_total', "SELECT COUNT(*) c FROM entities WHERE kind='hardware'").get() as { c: number }).c;
    const byCategory = this.prepare('hw_cat',
      "SELECT COALESCE(category,'其他') category, COUNT(*) count FROM entities WHERE kind='hardware' GROUP BY COALESCE(category,'其他') ORDER BY count DESC",
    ).all() as Array<{ category: string; count: number }>;
    return { total, byCategory };
  }

  list(limit: number): HardwareRow[] {
    if (limit > 0) {
      const stmt = this.prepare('hw_list_lim',
        `SELECT canonical, category, vendor_or_org AS vendor, homepage, mention_count AS mentionCount FROM entities WHERE kind='hardware' ORDER BY mention_count DESC LIMIT ?`,
      );
      return stmt.all(limit) as HardwareRow[];
    }
    const stmt = this.prepare('hw_list_all',
      `SELECT canonical, category, vendor_or_org AS vendor, homepage, mention_count AS mentionCount FROM entities WHERE kind='hardware' ORDER BY mention_count DESC`,
    );
    return stmt.all() as HardwareRow[];
  }

  page(opts: { offset: number; limit: number; q?: string; domain?: string }): { rows: HardwareRow[]; total: number } {
    const q = (opts.q ?? '').trim();
    const dom = domainFilterClause(opts.domain);
    let where = q ? `e.kind='hardware' AND (e.canonical LIKE ? OR e.vendor_or_org LIKE ?)` : `e.kind='hardware'`;
    where += dom.clause;
    const params: Array<string | number> = q ? [`%${q}%`, `%${q}%`] : [];
    params.push(...dom.params);
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM entities e WHERE ${where}`).get(...params) as { c: number }).c;
    const rows = this.db.prepare(
      `SELECT e.canonical, e.category, e.vendor_or_org AS vendor, e.homepage, e.mention_count AS mentionCount FROM entities e WHERE ${where} ORDER BY e.mention_count DESC LIMIT ? OFFSET ?`,
    ).all(...params, opts.limit, opts.offset) as HardwareRow[];
    return { rows, total };
  }
}

// ─── Asset repository ──────────────────────────────────────────────

const URL_BASE_SQL = `rtrim(CASE WHEN instr(url,'?')>0 THEN substr(url,1,instr(url,'?')-1) ELSE url END,'/')`;
const ASSET_DEDUP_SQL = `
  SELECT software, url, host, port, ip, version, operator, location,
         access, online_status AS onlineStatus, updated_at AS updatedAt FROM (
    SELECT *, ROW_NUMBER() OVER (
             PARTITION BY COALESCE(software,'') || '|' || ${URL_BASE_SQL}
             ORDER BY (ip IS NOT NULL AND ip<>'') DESC, updated_at DESC
           ) rn
    FROM asset_instances
  ) WHERE rn=1`;

class AssetRepo extends BaseRepo {
  summary(): AssetSummary {
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM (${ASSET_DEDUP_SQL})`).get() as { c: number }).c;
    const s = this.db.prepare(
      `SELECT
         SUM(CASE WHEN onlineStatus='online' THEN 1 ELSE 0 END) online,
         SUM(CASE WHEN onlineStatus='offline' THEN 1 ELSE 0 END) offline,
         SUM(CASE WHEN onlineStatus IS NULL OR onlineStatus NOT IN ('online','offline') THEN 1 ELSE 0 END) unknown,
         SUM(CASE WHEN port IS NOT NULL THEN 1 ELSE 0 END) withPort,
         SUM(CASE WHEN ip IS NOT NULL AND ip<>'' THEN 1 ELSE 0 END) withIp
       FROM (${ASSET_DEDUP_SQL})`,
    ).get() as { online: number; offline: number; unknown: number; withPort: number; withIp: number };
    const bySoftware = this.db.prepare(
      `SELECT COALESCE(NULLIF(software,''),'(未知)') software, COUNT(*) count
       FROM (${ASSET_DEDUP_SQL}) GROUP BY software ORDER BY count DESC LIMIT 20`,
    ).all() as Array<{ software: string; count: number }>;
    return { total, online: s.online ?? 0, offline: s.offline ?? 0, unknown: s.unknown ?? 0, withPort: s.withPort ?? 0, withIp: s.withIp ?? 0, bySoftware };
  }

  list(limit: number): AssetRow[] {
    const lim = limit > 0 ? ' LIMIT ?' : '';
    const sql = `SELECT * FROM (${ASSET_DEDUP_SQL}) ORDER BY (ip IS NOT NULL AND ip<>'') DESC, updatedAt DESC${lim}`;
    const stmt = this.db.prepare(sql);
    return (lim ? stmt.all(limit) : stmt.all()) as AssetRow[];
  }
}

// ─── Aggregator repository ─────────────────────────────────────────

const AGG_DEDUP_SQL = `
  SELECT url, domain, agg_type, listed_count, lists_software, updated_at FROM (
    SELECT url, domain, agg_type, listed_count, lists_software, updated_at,
           ROW_NUMBER() OVER (
             PARTITION BY ${URL_BASE_SQL}
             ORDER BY listed_count DESC, updated_at DESC
           ) rn
    FROM aggregators
  ) WHERE rn=1`;

class AggregatorRepo extends BaseRepo {
  summary(): AggregatorSummary {
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM (${AGG_DEDUP_SQL})`).get() as { c: number }).c;
    const byType = this.db.prepare(
      `SELECT COALESCE(agg_type,'?') aggType, COUNT(*) count FROM (${AGG_DEDUP_SQL}) GROUP BY agg_type ORDER BY count DESC`,
    ).all() as Array<{ aggType: string; count: number }>;
    return { total, byType };
  }

  list(limit: number): AggregatorRow[] {
    const lim = limit > 0 ? ' LIMIT ?' : '';
    const hasSummary = this.tableExists('aggregator_summaries')
      ? `EXISTS(SELECT 1 FROM aggregator_summaries s WHERE s.url=a.url AND s.status='ok')`
      : '0';
    const sql = `
    SELECT a.url, a.domain, a.agg_type AS aggType, a.listed_count AS listedCount,
           a.lists_software AS listsSoftware, a.updated_at AS updatedAt,
           ${hasSummary} AS hasSummary
    FROM (${AGG_DEDUP_SQL}) a
    ORDER BY a.listed_count DESC, a.updated_at DESC${lim}`;
    const stmt = this.db.prepare(sql);
    return (lim ? stmt.all(limit) : stmt.all()) as AggregatorRow[];
  }
}

// ─── Domain repository ─────────────────────────────────────────────

class DomainRepo extends BaseRepo {
  facet(): DomainFacetRow[] {
    if (!this.tableExists('domains') || !this.tableExists('entity_domains')) return [];
    return this.prepare('dm_facet',
      `SELECT d.domain_id AS domainId, d.name_zh AS nameZh, d.parent_id AS parentId,
              SUM(CASE WHEN e.kind='software' THEN 1 ELSE 0 END) AS software,
              SUM(CASE WHEN e.kind='protocol' THEN 1 ELSE 0 END) AS protocol,
              SUM(CASE WHEN e.kind='hardware' THEN 1 ELSE 0 END) AS hardware,
              COUNT(e.entity_id) AS total
       FROM domains d
       LEFT JOIN entity_domains ed ON ed.domain_id = d.domain_id
       LEFT JOIN entities e ON e.entity_id = ed.entity_id
       GROUP BY d.domain_id, d.name_zh, d.parent_id
       ORDER BY total DESC`,
    ).all() as DomainFacetRow[];
  }

  options(): Array<{ domainId: string; nameZh: string }> {
    if (!this.tableExists('domains')) return [];
    return this.prepare('dm_opts',
      'SELECT domain_id AS domainId, name_zh AS nameZh FROM domains WHERE parent_id IS NULL ORDER BY domain_id',
    ).all() as Array<{ domainId: string; nameZh: string }>;
  }
}

// ─── Frontier / timeseries helpers ─────────────────────────────────

class FrontierRepo extends BaseRepo {
  bySource(): Array<{ source: FrontierSource; count: number }> {
    return this.prepare('fr_src', 'SELECT source, COUNT(*) count FROM crawl_frontier GROUP BY source ORDER BY count DESC')
      .all() as Array<{ source: FrontierSource; count: number }>;
  }
}

// ─── Shared filter helpers ─────────────────────────────────────────

function domainFilterClause(domain: string | undefined): { clause: string; params: string[] } {
  const d = (domain ?? '').trim();
  if (!d || d === 'all') return { clause: '', params: [] };
  return {
    clause: ` AND EXISTS(SELECT 1 FROM entity_domains ed WHERE ed.entity_id=e.entity_id
              AND (ed.domain_id=? OR ed.domain_id IN (SELECT domain_id FROM domains WHERE parent_id=?)))`,
    params: [d, d],
  };
}

// ─── Per-db repo cache (WeakMap) ───────────────────────────────────

interface AllRepos {
  cost: CostRepo;
  keyword: KeywordRepo;
  page: PageRepo;
  extraction: ExtractionRepo;
  software: SoftwareRepo;
  protocol: ProtocolRepo;
  hardware: HardwareRepo;
  asset: AssetRepo;
  aggregator: AggregatorRepo;
  domain: DomainRepo;
  frontier: FrontierRepo;
}

const repoCache = new WeakMap<DB, AllRepos>();

function repos(db: DB): AllRepos {
  let r = repoCache.get(db);
  if (!r) {
    r = {
      cost: new CostRepo(db),
      keyword: new KeywordRepo(db),
      page: new PageRepo(db),
      extraction: new ExtractionRepo(db),
      software: new SoftwareRepo(db),
      protocol: new ProtocolRepo(db),
      hardware: new HardwareRepo(db),
      asset: new AssetRepo(db),
      aggregator: new AggregatorRepo(db),
      domain: new DomainRepo(db),
      frontier: new FrontierRepo(db),
    };
    repoCache.set(db, r);
  }
  return r;
}

// ─── Exported functions (signatures unchanged) ─────────────────────

function keywordStats(db: DB): KeywordStats {
  return repos(db).keyword.stats();
}

function costSummary(db: DB): CostSummary {
  return repos(db).cost.summary();
}

function frontierBySource(db: DB): Array<{ source: FrontierSource; count: number }> {
  return repos(db).frontier.bySource();
}

function pageTotals(db: DB): PageTotals {
  return repos(db).page.totals();
}

function extractionSummary(db: DB, minRelevance: number): ExtractionSummary {
  return repos(db).extraction.summary(minRelevance);
}

function softwareSummary(db: DB): SoftwareSummary {
  return repos(db).software.summary();
}

function softwareList(db: DB, limit: number): SoftwareRow[] {
  return repos(db).software.list(limit);
}

export function softwarePage(db: DB, opts: { offset: number; limit: number; q?: string; domain?: string; port?: string }): { rows: SoftwareRow[]; total: number } {
  return repos(db).software.page(opts);
}

function protocolSummary(db: DB): ProtocolSummary {
  return repos(db).protocol.summary();
}

function protocolList(db: DB, limit: number): ProtocolRow[] {
  return repos(db).protocol.list(limit);
}

export function protocolPage(db: DB, opts: { offset: number; limit: number; q?: string; domain?: string }): { rows: ProtocolRow[]; total: number } {
  return repos(db).protocol.page(opts);
}

function hardwareSummary(db: DB): HardwareSummary {
  return repos(db).hardware.summary();
}

function hardwareList(db: DB, limit: number): HardwareRow[] {
  return repos(db).hardware.list(limit);
}

export function hardwarePage(db: DB, opts: { offset: number; limit: number; q?: string; domain?: string }): { rows: HardwareRow[]; total: number } {
  return repos(db).hardware.page(opts);
}

function domainFacet(db: DB): DomainFacetRow[] {
  return repos(db).domain.facet();
}

export function domainOptions(db: DB): Array<{ domainId: string; nameZh: string }> {
  return repos(db).domain.options();
}

function assetSummary(db: DB): AssetSummary {
  return repos(db).asset.summary();
}

function assetList(db: DB, limit: number): AssetRow[] {
  return repos(db).asset.list(limit);
}

function aggregatorSummary(db: DB): AggregatorSummary {
  return repos(db).aggregator.summary();
}

function aggregatorList(db: DB, limit: number): AggregatorRow[] {
  return repos(db).aggregator.list(limit);
}

/** 汇总看板一屏所需的四类导航（软件/协议/资产/聚合站）+ 流水线队列/抽取概况，供 /api/snapshot 一次返回、前端轮询。 */
export function buildSnapshot(db: DB, opts: { recent?: number; runs?: number; minRelevance?: number } = {}): DashboardSnapshot {
  const recent = opts.recent ?? 50;
  const runs = opts.runs ?? 20;
  const minRelevance = opts.minRelevance ?? 0.5;
  return {
    generatedAt: new Date().toISOString(),
    costs: costSummary(db),
    frontier: new FrontierStore(db).stats(),
    frontierBySource: frontierBySource(db),
    pages: pageTotals(db),
    extraction: extractionSummary(db, minRelevance),
    software: softwareSummary(db),
    protocols: protocolSummary(db),
    hardware: hardwareSummary(db),
    assets: assetSummary(db),
    aggregators: aggregatorSummary(db),
    domainFacet: domainFacet(db),
    softwareList: softwareList(db, recent),
    protocolList: protocolList(db, recent),
    hardwareList: hardwareList(db, recent),
    assetList: assetList(db, recent),
    aggregatorList: aggregatorList(db, recent),
    runs: new MetricsStore(db).listRuns(runs),
    keywords: keywordStats(db),
  };
}

// ─── Timeseries ────────────────────────────────────────────────────

export interface TimeseriesPoint {
  t: string;
  pages: number;
  keep: number;
  extractions: number;
  entities: number;
  candidates: number;
  llmUsd: number;
  serperCalls: number;
  frontierEnq: number;
  frontierOut: number;
  frontierQueued?: number;
}

export function buildTimeseries(db: DB, hours = 12, bucketMinutes = 10): { bucketMinutes: number; points: TimeseriesPoint[] } {
  const now = Math.floor(Date.now() / 1000);
  return bucketedSeries(db, now - hours * 3600, bucketMinutes);
}

export function buildRunTimeseries(db: DB): {
  runStartedAt: string | null;
  bucketMinutes: number;
  points: TimeseriesPoint[];
  totals: Omit<TimeseriesPoint, 't'>;
} {
  const hasRuns = db
    .prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='pipeline_runs'")
    .get() as { c: number };
  const row = hasRuns.c
    ? (db.prepare('SELECT MAX(started_at) s FROM pipeline_runs').get() as { s: string | null })
    : { s: null };
  const runStartedAt = row.s;
  const totals: Omit<TimeseriesPoint, 't'> = { pages: 0, keep: 0, extractions: 0, entities: 0, candidates: 0, llmUsd: 0, serperCalls: 0, frontierEnq: 0, frontierOut: 0 };
  if (!runStartedAt) return { runStartedAt: null, bucketMinutes: 1, points: [], totals };
  const startSec = Math.floor(new Date(runStartedAt).getTime() / 1000);
  const durMin = Math.max(1, (Math.floor(Date.now() / 1000) - startSec) / 60);
  const bucketMinutes = Math.max(1, Math.ceil(durMin / 180));
  const { points } = bucketedSeries(db, startSec, bucketMinutes);
  for (const p of points) {
    totals.pages += p.pages;
    totals.keep += p.keep;
    totals.extractions += p.extractions;
    totals.entities += p.entities;
    totals.candidates += p.candidates;
    totals.llmUsd += p.llmUsd;
    totals.serperCalls += p.serperCalls;
    totals.frontierEnq += p.frontierEnq;
    totals.frontierOut += p.frontierOut;
  }
  totals.llmUsd = Math.round(totals.llmUsd * 10000) / 10000;
  const queuedNow = (db.prepare("SELECT COUNT(*) c FROM crawl_frontier WHERE status='queued'").get() as { c: number }).c;
  let depth = queuedNow;
  for (let i = points.length - 1; i >= 0; i--) {
    points[i].frontierQueued = Math.max(0, depth);
    depth = depth - points[i].frontierEnq + points[i].frontierOut;
  }
  return { runStartedAt, bucketMinutes, points, totals };
}

function bucketedSeries(db: DB, sinceSec: number, bucketMinutes: number): { bucketMinutes: number; points: TimeseriesPoint[] } {
  const sec = bucketMinutes * 60;
  const now = Math.floor(Date.now() / 1000);
  const since = Math.floor(sinceSec / sec) * sec;
  const map = new Map<number, TimeseriesPoint>();
  for (let b = since; b <= now; b += sec) {
    map.set(b, { t: new Date(b * 1000).toISOString(), pages: 0, keep: 0, extractions: 0, entities: 0, candidates: 0, llmUsd: 0, serperCalls: 0, frontierEnq: 0, frontierOut: 0 });
  }
  const bucket = (col: string): string => `(CAST(strftime('%s', ${col}) AS INTEGER) / ${sec}) * ${sec}`;
  const merge = (rows: Array<{ b: number } & Record<string, number>>, apply: (p: TimeseriesPoint, r: Record<string, number>) => void): void => {
    for (const r of rows) {
      const p = map.get(r.b);
      if (p) apply(p, r);
    }
  };
  merge(
    db.prepare(
      `SELECT ${bucket('fetched_at')} b, COUNT(*) c,
              SUM(CASE WHEN status='ok' AND text_len>=80 THEN 1 ELSE 0 END) k
         FROM pages WHERE fetched_at IS NOT NULL AND CAST(strftime('%s', fetched_at) AS INTEGER) >= ? GROUP BY b`,
    ).all(since) as Array<{ b: number; c: number; k: number }>,
    (p, r) => { p.pages = r.c; p.keep = r.k; },
  );
  merge(
    db.prepare(`SELECT ${bucket('extracted_at')} b, COUNT(*) c FROM page_extractions WHERE extracted_at IS NOT NULL AND CAST(strftime('%s', extracted_at) AS INTEGER) >= ? GROUP BY b`)
      .all(since) as Array<{ b: number; c: number }>,
    (p, r) => { p.extractions = r.c; },
  );
  merge(
    db.prepare(`SELECT ${bucket('updated_at')} b, COUNT(*) c FROM entities WHERE updated_at IS NOT NULL AND CAST(strftime('%s', updated_at) AS INTEGER) >= ? GROUP BY b`)
      .all(since) as Array<{ b: number; c: number }>,
    (p, r) => { p.entities = r.c; },
  );
  merge(
    db.prepare(`SELECT ${bucket('created_at')} b, COUNT(*) c FROM url_candidates WHERE created_at IS NOT NULL AND CAST(strftime('%s', created_at) AS INTEGER) >= ? GROUP BY b`)
      .all(since) as Array<{ b: number; c: number }>,
    (p, r) => { p.candidates = r.c; },
  );
  merge(
    db.prepare(`SELECT ${bucket('enqueued_at')} b, COUNT(*) c FROM crawl_frontier WHERE enqueued_at IS NOT NULL AND CAST(strftime('%s', enqueued_at) AS INTEGER) >= ? GROUP BY b`)
      .all(since) as Array<{ b: number; c: number }>,
    (p, r) => { p.frontierEnq = r.c; },
  );
  merge(
    db.prepare(
      `SELECT ${bucket('updated_at')} b, COUNT(*) c FROM crawl_frontier
        WHERE status IN ('done','blocked','skipped') AND updated_at IS NOT NULL AND CAST(strftime('%s', updated_at) AS INTEGER) >= ? GROUP BY b`,
    ).all(since) as Array<{ b: number; c: number }>,
    (p, r) => { p.frontierOut = r.c; },
  );
  const isSerper = SERPER_FILTER_CONDITION;
  merge(
    db.prepare(
      `SELECT ${bucket('ts')} b,
              COALESCE(SUM(CASE WHEN NOT ${isSerper} THEN cost_usd ELSE 0 END),0) usd,
              COALESCE(SUM(CASE WHEN ${isSerper} THEN tokens_in ELSE 0 END),0) sc
         FROM llm_spend WHERE CAST(strftime('%s', ts) AS INTEGER) >= ? GROUP BY b`,
    ).all(since) as Array<{ b: number; usd: number; sc: number }>,
    (p, r) => { p.llmUsd = Math.round(r.usd * 10000) / 10000; p.serperCalls = r.sc; },
  );
  return { bucketMinutes, points: [...map.values()] };
}

// ─── CSV export ────────────────────────────────────────────────────

export type ExportType = 'software' | 'protocol' | 'hardware' | 'asset' | 'aggregator';

function toCsv(headers: string[], rows: Array<Array<string | number | null>>): string {
  const cell = (v: string | number | null): string => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.map(cell).join(',')];
  for (const r of rows) lines.push(r.map(cell).join(','));
  return '\ufeff' + lines.join('\r\n');
}

export function exportCsv(db: DB, type: ExportType): string {
  if (type === 'software') {
    const rows = softwareList(db, 0);
    return toCsv(
      ['canonical', 'category', 'vendor_or_org', 'lang', 'license', 'repo_url', 'homepage', 'mention_count', 'instance_count', 'needs_review'],
      rows.map((x) => [x.canonical, x.category, x.vendor, x.lang, x.license, x.repoUrl, x.homepage, x.mentionCount, x.instanceCount, x.needsReview]),
    );
  }
  if (type === 'protocol') {
    const rows = protocolList(db, 0);
    return toCsv(['canonical', 'category', 'mention_count'], rows.map((x) => [x.canonical, x.category, x.mentionCount]));
  }
  if (type === 'hardware') {
    const rows = hardwareList(db, 0);
    return toCsv(
      ['canonical', 'category', 'vendor_or_org', 'homepage', 'mention_count'],
      rows.map((x) => [x.canonical, x.category, x.vendor, x.homepage, x.mentionCount]),
    );
  }
  if (type === 'asset') {
    const rows = assetList(db, 0);
    return toCsv(
      ['software', 'endpoint', 'host', 'port', 'ip', 'version', 'operator', 'location', 'access', 'online_status_extracted', 'updated_at'],
      rows.map((x) => [x.software, x.url, x.host, x.port, x.ip, x.version, x.operator, x.location, x.access, x.onlineStatus, x.updatedAt]),
    );
  }
  const rows = aggregatorList(db, 0);
  return toCsv(
    ['domain', 'agg_type', 'listed_count', 'lists_software', 'url', 'updated_at'],
    rows.map((x) => [x.domain, x.aggType, x.listedCount, x.listsSoftware, x.url, x.updatedAt]),
  );
}
