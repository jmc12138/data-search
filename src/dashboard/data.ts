import type Database from 'better-sqlite3';
import { FrontierStore, type FrontierStats, type FrontierSource } from '../frontier/frontier-store.js';
import { MetricsStore, type CrawlRunRecord } from '../crawl/metrics-store.js';
import { CandidateStore, type CandidateStats } from '../discovery/candidate-store.js';
import { KeywordStore, type KeywordStats } from '../discovery/keyword-store.js';

type DB = InstanceType<typeof Database>;

export interface EntitySummary {
  total: number;
  needsReview: number;
  instances: number;
  byKind: Array<{ kind: string; count: number }>;
}

export interface RecentEntity {
  canonical: string;
  kind: string;
  layer: string | null;
  mentionCount: number;
  instanceCount: number;
  needsReview: number;
  updatedAt: string | null;
}

export interface RecentPage {
  url: string;
  domain: string | null;
  status: string;
  isAsset: number | null;
  isDiscovery: number | null;
  role: string | null;
  source: string | null;
  extracted: number;
  fetchedAt: string;
}

export interface RecentCandidate {
  url: string;
  kind: string;
  origin: string | null;
  status: string;
  score: number | null;
  createdAt: string;
}

export interface PageTotals {
  total: number;
  ok: number;
  keep: number;
  extractionBacklog: number;
}

export interface DashboardSnapshot {
  generatedAt: string;
  frontier: FrontierStats;
  frontierBySource: Array<{ source: FrontierSource; count: number }>;
  pages: PageTotals;
  keywords: KeywordStats;
  candidates: CandidateStats;
  candidatesByKind: Array<{ kind: string; count: number }>;
  entities: EntitySummary;
  runs: CrawlRunRecord[];
  recentEntities: RecentEntity[];
  recentPages: RecentPage[];
  recentCandidates: RecentCandidate[];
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

function entitySummary(db: DB): EntitySummary {
  const total = (db.prepare('SELECT COUNT(*) c FROM entities').get() as { c: number }).c;
  const needsReview = (db.prepare('SELECT COUNT(*) c FROM entities WHERE needs_review = 1').get() as { c: number }).c;
  const instances = (db.prepare('SELECT COUNT(*) c FROM asset_instances').get() as { c: number }).c;
  const byKind = db
    .prepare('SELECT kind, COUNT(*) count FROM entities GROUP BY kind ORDER BY count DESC')
    .all() as Array<{ kind: string; count: number }>;
  return { total, needsReview, instances, byKind };
}

function recentEntities(db: DB, limit: number): RecentEntity[] {
  return db
    .prepare(
      `SELECT canonical, kind, layer, mention_count AS mentionCount, instance_count AS instanceCount,
              needs_review AS needsReview, updated_at AS updatedAt
       FROM entities ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(limit) as RecentEntity[];
}

function recentPages(db: DB, limit: number): RecentPage[] {
  return db
    .prepare(
      // 一个 url_hash 可能有多条 page_labels（每 provider 一行），用 MAX 聚合成确定值：
      // 任一 provider 判 asset/discovery 即记为 1，避免裸列取到不确定行。
      // 先取最近 N 页再 JOIN，避免全表 GROUP BY。
      `SELECT p.url AS url, p.domain AS domain, p.status AS status,
              MAX(l.is_asset) AS isAsset, MAX(l.is_discovery) AS isDiscovery, MAX(l.role) AS role,
              MAX(f.source) AS source,
              MAX(CASE WHEN e.url_hash IS NULL THEN 0 ELSE 1 END) AS extracted,
              p.fetched_at AS fetchedAt
       FROM (SELECT url_hash, url, domain, status, fetched_at
             FROM pages ORDER BY fetched_at DESC LIMIT ?) p
       LEFT JOIN page_labels l ON l.url_hash = p.url_hash
       LEFT JOIN crawl_frontier f ON f.url_hash = p.url_hash
       LEFT JOIN page_extractions e ON e.url_hash = p.url_hash
       GROUP BY p.url_hash
       ORDER BY p.fetched_at DESC`,
    )
    .all(limit) as RecentPage[];
}

function recentCandidates(db: DB, limit: number): RecentCandidate[] {
  return db
    .prepare(
      `SELECT url, kind, origin, status, score, created_at AS createdAt
       FROM url_candidates ORDER BY created_at DESC LIMIT ?`,
    )
    .all(limit) as RecentCandidate[];
}

/** 汇总看板一屏所需的全部指标/队列/实体/近况，供 /api/snapshot 一次返回、前端轮询。 */
export function buildSnapshot(db: DB, opts: { recent?: number; runs?: number } = {}): DashboardSnapshot {
  const recent = opts.recent ?? 20;
  const runs = opts.runs ?? 20;
  return {
    generatedAt: new Date().toISOString(),
    frontier: new FrontierStore(db).stats(),
    frontierBySource: frontierBySource(db),
    pages: pageTotals(db),
    keywords: new KeywordStore(db).stats(),
    candidates: new CandidateStore(db).stats(),
    candidatesByKind: db
      .prepare('SELECT kind, COUNT(*) count FROM url_candidates GROUP BY kind ORDER BY count DESC')
      .all() as Array<{ kind: string; count: number }>,
    entities: entitySummary(db),
    runs: new MetricsStore(db).listRuns(runs),
    recentEntities: recentEntities(db, recent),
    recentPages: recentPages(db, recent),
    recentCandidates: recentCandidates(db, recent),
  };
}
