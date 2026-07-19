import type Database from 'better-sqlite3';
import { FrontierStore, type FrontierStats, type FrontierSource } from '../frontier/frontier-store.js';
import { MetricsStore, type CrawlRunRecord } from '../crawl/metrics-store.js';

type DB = InstanceType<typeof Database>;

export interface PageTotals {
  total: number;
  ok: number;
  keep: number;
  extractionBacklog: number;
}

export interface ExtractionSummary {
  total: number; // 已抽取页数
  relevantAbove: number; // relevance >= 阈值
  relevantBelow: number; // relevance < 阈值（只留记录，不建实体）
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
  hasSummary: number; // 是否有成功摘要（github_repos.status='ok'）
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

/** 领域分布（可扩展维度）：每个领域下 software/protocol/hardware 实体数。 */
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
  listsSoftware: string | null; // JSON 数组文本
  updatedAt: string | null;
  hasSummary: number;
}

export interface DashboardSnapshot {
  generatedAt: string;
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
}

function frontierBySource(db: DB): Array<{ source: FrontierSource; count: number }> {
  return db
    .prepare('SELECT source, COUNT(*) count FROM crawl_frontier GROUP BY source ORDER BY count DESC')
    .all() as Array<{ source: FrontierSource; count: number }>;
}

function pageTotals(db: DB): PageTotals {
  const total = (db.prepare('SELECT COUNT(*) c FROM pages').get() as { c: number }).c;
  const ok = (db.prepare("SELECT COUNT(*) c FROM pages WHERE status = 'ok'").get() as { c: number }).c;
  const keep = (
    db
      .prepare(
        `SELECT COUNT(*) c FROM pages p
         JOIN v_keep_pages k ON k.url_hash = p.url_hash
         WHERE p.status = 'ok'`,
      )
      .get() as { c: number }
  ).c;
  const extractionBacklog = (
    db
      .prepare(
        `SELECT COUNT(*) c FROM pages p
         JOIN v_keep_pages k ON k.url_hash = p.url_hash
         LEFT JOIN page_extractions e ON e.url_hash = p.url_hash
         WHERE p.status = 'ok' AND e.url_hash IS NULL`,
      )
      .get() as { c: number }
  ).c;
  return { total, ok, keep, extractionBacklog };
}

function extractionSummary(db: DB, minRelevance: number): ExtractionSummary {
  const total = (db.prepare('SELECT COUNT(*) c FROM page_extractions').get() as { c: number }).c;
  const relevantAbove = (
    db.prepare('SELECT COUNT(*) c FROM page_extractions WHERE relevance >= ?').get(minRelevance) as { c: number }
  ).c;
  const relevantBelow = (
    db
      .prepare('SELECT COUNT(*) c FROM page_extractions WHERE relevance IS NOT NULL AND relevance < ?')
      .get(minRelevance) as { c: number }
  ).c;
  const byClass = db
    .prepare(
      "SELECT COALESCE(page_class,'?') pageClass, COUNT(*) count FROM page_extractions GROUP BY page_class ORDER BY count DESC",
    )
    .all() as Array<{ pageClass: string; count: number }>;
  return { total, relevantAbove, relevantBelow, minRelevance, byClass };
}

function softwareSummary(db: DB): SoftwareSummary {
  const total = (db.prepare("SELECT COUNT(*) c FROM entities WHERE kind='software'").get() as { c: number }).c;
  const needsReview = (
    db.prepare("SELECT COUNT(*) c FROM entities WHERE kind='software' AND needs_review=1").get() as { c: number }
  ).c;
  // 「带仓库」按合并后的最终仓库口径统计（摘要仓库优先、实体兜底），与表格一致。
  const withRepo = (
    db
      .prepare(`SELECT COUNT(*) c FROM (${softwareSelectSql(db, `e.kind='software'`)}) WHERE repoUrl IS NOT NULL AND repoUrl<>''`)
      .get() as { c: number }
  ).c;
  const byCategory = db
    .prepare(
      "SELECT COALESCE(category,'其他') category, COUNT(*) count FROM entities WHERE kind='software' GROUP BY COALESCE(category,'其他') ORDER BY count DESC",
    )
    .all() as Array<{ category: string; count: number }>;
  return { total, needsReview, withRepo, byCategory };
}

function tableExists(db: DB, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) != null;
}

/**
 * 软件最终字段的唯一合并点：摘要行（github_repos，每个 canonical 取一条、优先 status='ok'，
 * 与详情卡片的 githubGet 同一取行规则）字段优先，摘要缺失该字段时用 entities 抽取字段兜底。
 * 表格分页、全量列表、CSV 导出都走这里，保证各出口数据一致。
 */
function softwareSelectSql(db: DB, where: string): string {
  if (!tableExists(db, 'github_repos')) {
    return `SELECT canonical, category, repo_url AS repoUrl, homepage, vendor_or_org AS vendor,
              license, lang, mention_count AS mentionCount, instance_count AS instanceCount,
              needs_review AS needsReview, 0 AS hasSummary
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
            COALESCE(g.ok, 0) AS hasSummary
       FROM entities e
       LEFT JOIN (
         SELECT canonical, repo_url, homepage, vendor, license, language, category, (status='ok') AS ok FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY canonical ORDER BY (status='ok') DESC) rn
           FROM github_repos
         ) WHERE rn=1
       ) g ON g.canonical = e.canonical
       WHERE ${where}`;
}

function softwareList(db: DB, limit: number): SoftwareRow[] {
  const lim = limit > 0 ? ' LIMIT ?' : '';
  const stmt = db.prepare(
    `${softwareSelectSql(db, `e.kind='software'`)}
     ORDER BY e.mention_count DESC, e.instance_count DESC${lim}`,
  );
  return (lim ? stmt.all(limit) : stmt.all()) as SoftwareRow[];
}

/** 实体属于某领域的过滤子句（EXISTS entity_domains），要求外层 entities 别名为 e。 */
function domainFilterClause(domain: string | undefined): { clause: string; param: string | null } {
  const d = (domain ?? '').trim();
  if (!d || d === 'all') return { clause: '', param: null };
  return { clause: ` AND EXISTS(SELECT 1 FROM entity_domains ed WHERE ed.entity_id=e.entity_id AND ed.domain_id=?)`, param: d };
}

/** 软件列表分页（看板表格每次只加载一页），支持名称/vendor + 领域过滤。 */
export function softwarePage(db: DB, opts: { offset: number; limit: number; q?: string; domain?: string }): { rows: SoftwareRow[]; total: number } {
  const q = (opts.q ?? '').trim();
  const dom = domainFilterClause(opts.domain);
  let where = q ? `e.kind='software' AND (e.canonical LIKE ? OR e.vendor_or_org LIKE ?)` : `e.kind='software'`;
  where += dom.clause;
  const params: Array<string | number> = q ? [`%${q}%`, `%${q}%`] : [];
  if (dom.param) params.push(dom.param);
  const total = (
    db.prepare(`SELECT COUNT(*) c FROM entities e WHERE ${where}`).get(...params) as { c: number }
  ).c;
  const rows = db
    .prepare(
      `${softwareSelectSql(db, where)}
       ORDER BY e.mention_count DESC, e.instance_count DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, opts.limit, opts.offset) as SoftwareRow[];
  return { rows, total };
}

function protocolSummary(db: DB): ProtocolSummary {
  const total = (db.prepare("SELECT COUNT(*) c FROM entities WHERE kind='protocol'").get() as { c: number }).c;
  const byCategory = db
    .prepare(
      "SELECT COALESCE(category,'其他') category, COUNT(*) count FROM entities WHERE kind='protocol' GROUP BY COALESCE(category,'其他') ORDER BY count DESC",
    )
    .all() as Array<{ category: string; count: number }>;
  return { total, byCategory };
}

function protocolList(db: DB, limit: number): ProtocolRow[] {
  const lim = limit > 0 ? ' LIMIT ?' : '';
  const stmt = db.prepare(
    `SELECT canonical, category, mention_count AS mentionCount
     FROM entities WHERE kind='protocol'
     ORDER BY mention_count DESC${lim}`,
  );
  return (lim ? stmt.all(limit) : stmt.all()) as ProtocolRow[];
}

/** 协议列表分页（支持名称 + 领域过滤）。 */
export function protocolPage(db: DB, opts: { offset: number; limit: number; q?: string; domain?: string }): { rows: ProtocolRow[]; total: number } {
  const q = (opts.q ?? '').trim();
  const dom = domainFilterClause(opts.domain);
  let where = q ? `e.kind='protocol' AND e.canonical LIKE ?` : `e.kind='protocol'`;
  where += dom.clause;
  const params: Array<string | number> = q ? [`%${q}%`] : [];
  if (dom.param) params.push(dom.param);
  const total = (db.prepare(`SELECT COUNT(*) c FROM entities e WHERE ${where}`).get(...params) as { c: number }).c;
  const rows = db
    .prepare(
      `SELECT e.canonical, e.category, e.mention_count AS mentionCount
       FROM entities e WHERE ${where}
       ORDER BY e.mention_count DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, opts.limit, opts.offset) as ProtocolRow[];
  return { rows, total };
}

function hardwareSummary(db: DB): HardwareSummary {
  const total = (db.prepare("SELECT COUNT(*) c FROM entities WHERE kind='hardware'").get() as { c: number }).c;
  const byCategory = db
    .prepare(
      "SELECT COALESCE(category,'其他') category, COUNT(*) count FROM entities WHERE kind='hardware' GROUP BY COALESCE(category,'其他') ORDER BY count DESC",
    )
    .all() as Array<{ category: string; count: number }>;
  return { total, byCategory };
}

function hardwareList(db: DB, limit: number): HardwareRow[] {
  const lim = limit > 0 ? ' LIMIT ?' : '';
  const stmt = db.prepare(
    `SELECT canonical, category, vendor_or_org AS vendor, homepage, mention_count AS mentionCount
     FROM entities WHERE kind='hardware'
     ORDER BY mention_count DESC${lim}`,
  );
  return (lim ? stmt.all(limit) : stmt.all()) as HardwareRow[];
}

/** 硬件列表分页（支持名称 + 领域过滤）。 */
export function hardwarePage(db: DB, opts: { offset: number; limit: number; q?: string; domain?: string }): { rows: HardwareRow[]; total: number } {
  const q = (opts.q ?? '').trim();
  const dom = domainFilterClause(opts.domain);
  let where = q ? `e.kind='hardware' AND (e.canonical LIKE ? OR e.vendor_or_org LIKE ?)` : `e.kind='hardware'`;
  where += dom.clause;
  const params: Array<string | number> = q ? [`%${q}%`, `%${q}%`] : [];
  if (dom.param) params.push(dom.param);
  const total = (db.prepare(`SELECT COUNT(*) c FROM entities e WHERE ${where}`).get(...params) as { c: number }).c;
  const rows = db
    .prepare(
      `SELECT e.canonical, e.category, e.vendor_or_org AS vendor, e.homepage, e.mention_count AS mentionCount
       FROM entities e WHERE ${where}
       ORDER BY e.mention_count DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, opts.limit, opts.offset) as HardwareRow[];
  return { rows, total };
}

/** 领域分布 facet：每领域下各 kind 实体数（表不存在时返回空）。 */
function domainFacet(db: DB): DomainFacetRow[] {
  if (!tableExists(db, 'domains') || !tableExists(db, 'entity_domains')) return [];
  return db
    .prepare(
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
    )
    .all() as DomainFacetRow[];
}

/** 领域下拉选项（前端筛选用）。 */
export function domainOptions(db: DB): Array<{ domainId: string; nameZh: string }> {
  if (!tableExists(db, 'domains')) return [];
  return db.prepare('SELECT domain_id AS domainId, name_zh AS nameZh FROM domains ORDER BY parent_id IS NOT NULL, domain_id').all() as Array<{
    domainId: string;
    nameZh: string;
  }>;
}

// 去重键：去掉 query 串与结尾斜杠（同一端点 http://h:p/ 与 http://h:p/?x 视为一条）。
const URL_BASE_SQL = `rtrim(CASE WHEN instr(url,'?')>0 THEN substr(url,1,instr(url,'?')-1) ELSE url END,'/')`;

// 资产去重：同软件 + 同端点(去 query/斜杠) 只留最有信息(带IP优先、最近)的一条。
const ASSET_DEDUP_SQL = `
  SELECT software, url, host, port, ip, version, operator, location,
         access, online_status AS onlineStatus, updated_at AS updatedAt FROM (
    SELECT *, ROW_NUMBER() OVER (
             PARTITION BY COALESCE(software,'') || '|' || ${URL_BASE_SQL}
             ORDER BY (ip IS NOT NULL AND ip<>'') DESC, updated_at DESC
           ) rn
    FROM asset_instances
  ) WHERE rn=1`;

function assetSummary(db: DB): AssetSummary {
  const total = (db.prepare(`SELECT COUNT(*) c FROM (${ASSET_DEDUP_SQL})`).get() as { c: number }).c;
  const s = db
    .prepare(
      `SELECT
         SUM(CASE WHEN onlineStatus='online' THEN 1 ELSE 0 END) online,
         SUM(CASE WHEN onlineStatus='offline' THEN 1 ELSE 0 END) offline,
         SUM(CASE WHEN onlineStatus IS NULL OR onlineStatus NOT IN ('online','offline') THEN 1 ELSE 0 END) unknown,
         SUM(CASE WHEN port IS NOT NULL THEN 1 ELSE 0 END) withPort,
         SUM(CASE WHEN ip IS NOT NULL AND ip<>'' THEN 1 ELSE 0 END) withIp
       FROM (${ASSET_DEDUP_SQL})`,
    )
    .get() as { online: number; offline: number; unknown: number; withPort: number; withIp: number };
  const bySoftware = db
    .prepare(
      `SELECT COALESCE(NULLIF(software,''),'(未知)') software, COUNT(*) count
       FROM (${ASSET_DEDUP_SQL}) GROUP BY software ORDER BY count DESC LIMIT 20`,
    )
    .all() as Array<{ software: string; count: number }>;
  return {
    total,
    online: s.online ?? 0,
    offline: s.offline ?? 0,
    unknown: s.unknown ?? 0,
    withPort: s.withPort ?? 0,
    withIp: s.withIp ?? 0,
    bySoftware,
  };
}

function assetList(db: DB, limit: number): AssetRow[] {
  const lim = limit > 0 ? ' LIMIT ?' : '';
  const sql = `SELECT * FROM (${ASSET_DEDUP_SQL}) ORDER BY (ip IS NOT NULL AND ip<>'') DESC, updatedAt DESC${lim}`;
  const stmt = db.prepare(sql);
  return (lim ? stmt.all(limit) : stmt.all()) as AssetRow[];
}

// 聚合站去重：同一 URL（去 query/结尾斜杠）只留 listed_count 最大、最近更新的一条。
const AGG_DEDUP_SQL = `
  SELECT url, domain, agg_type, listed_count, lists_software, updated_at FROM (
    SELECT url, domain, agg_type, listed_count, lists_software, updated_at,
           ROW_NUMBER() OVER (
             PARTITION BY ${URL_BASE_SQL}
             ORDER BY listed_count DESC, updated_at DESC
           ) rn
    FROM aggregators
  ) WHERE rn=1`;

function aggregatorSummary(db: DB): AggregatorSummary {
  const total = (db.prepare(`SELECT COUNT(*) c FROM (${AGG_DEDUP_SQL})`).get() as { c: number }).c;
  const byType = db
    .prepare(
      `SELECT COALESCE(agg_type,'?') aggType, COUNT(*) count FROM (${AGG_DEDUP_SQL}) GROUP BY agg_type ORDER BY count DESC`,
    )
    .all() as Array<{ aggType: string; count: number }>;
  return { total, byType };
}

function aggTableExists(db: DB): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='aggregator_summaries'").get() != null;
}

function aggregatorList(db: DB, limit: number): AggregatorRow[] {
  const lim = limit > 0 ? ' LIMIT ?' : '';
  const hasSummary = aggTableExists(db)
    ? `EXISTS(SELECT 1 FROM aggregator_summaries s WHERE s.url=a.url AND s.status='ok')`
    : '0';
  const sql = `
    SELECT a.url, a.domain, a.agg_type AS aggType, a.listed_count AS listedCount,
           a.lists_software AS listsSoftware, a.updated_at AS updatedAt,
           ${hasSummary} AS hasSummary
    FROM (${AGG_DEDUP_SQL}) a
    ORDER BY a.listed_count DESC, a.updated_at DESC${lim}`;
  const stmt = db.prepare(sql);
  return (lim ? stmt.all(limit) : stmt.all()) as AggregatorRow[];
}

/** 汇总看板一屏所需的四类导航（软件/协议/资产/聚合站）+ 流水线队列/抽取概况，供 /api/snapshot 一次返回、前端轮询。 */
export function buildSnapshot(db: DB, opts: { recent?: number; runs?: number; minRelevance?: number } = {}): DashboardSnapshot {
  const recent = opts.recent ?? 50;
  const runs = opts.runs ?? 20;
  const minRelevance = opts.minRelevance ?? 0.5;
  return {
    generatedAt: new Date().toISOString(),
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
  };
}

export type ExportType = 'software' | 'protocol' | 'hardware' | 'asset' | 'aggregator';

function toCsv(headers: string[], rows: Array<Array<string | number | null>>): string {
  const cell = (v: string | number | null): string => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.map(cell).join(',')];
  for (const r of rows) lines.push(r.map(cell).join(','));
  return '\ufeff' + lines.join('\r\n'); // BOM，Excel 正确识别 UTF-8
}

/** 导出某一类的全量去重数据为 CSV（下载用）。 */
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
