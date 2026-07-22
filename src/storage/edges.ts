import type Database from 'better-sqlite3';
import { normalizeEntityName } from '../taxonomy.js';
import { isPublicSuffixLike } from '../normalize.js';

type DB = InstanceType<typeof Database>;

/**
 * 从既有各表幂等回填「关系图」边（source='backfill'）：
 * - asset  --instance_of--> entity(软件)         （asset_instances.entity_id）
 * - asset  --in_domain----> domain               （asset_instances.domain_id）
 * - entity --in_domain----> domain               （entity_domains）
 * - aggregator --lists_software--> entity(软件)   （aggregators.lists_software 按名匹配 entities）
 * - aggregator --aggregates--> asset(实例)        （aggregators.listed_endpoints 按 URL/主机精确匹配 asset_instances）
 *
 * 打通后「聚合站→软件→实例→领域」多跳查询只需沿 edges 一条 JOIN。每次 applySchema 重建，
 * 保证新爬到的实例/聚合站自动进图；抽取管线也会增量写高频边（见 recordInstanceEdges）。
 * 数据量小（数千行），全量重建 <100ms。重建时**保留每条边已有的 first_seen**（先快照再删重插），
 * 避免每次启动把首次入图时间抹成当下。
 */
export function rebuildBackfillEdges(db: DB): { edges: number } {
  if (!tableExists(db, 'edges')) return { edges: 0 };
  const now = new Date().toISOString();
  // 快照既有 backfill 边的 first_seen，重插时沿用（无则用 now）。
  const prevFirstSeen = new Map<string, string>();
  for (const e of db
    .prepare("SELECT src_kind, src_id, rel, dst_kind, dst_id, first_seen FROM edges WHERE source='backfill'")
    .all() as Array<{ src_kind: string; src_id: string; rel: string; dst_kind: string; dst_id: string; first_seen: string | null }>) {
    if (e.first_seen) prevFirstSeen.set(edgeKey(e.src_kind, e.src_id, e.rel, e.dst_kind, e.dst_id), e.first_seen);
  }
  const insRaw = db.prepare(
    `INSERT OR IGNORE INTO edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, source, first_seen)
     VALUES (?, ?, ?, ?, ?, ?, 'backfill', ?)`,
  );
  const ins = (sk: string, si: string, rel: string, dk: string, di: string, conf: number, _now: string): void => {
    const seen = prevFirstSeen.get(edgeKey(sk, si, rel, dk, di)) ?? _now;
    insRaw.run(sk, si, rel, dk, di, conf, seen);
  };
  return db.transaction((): { edges: number } => {
    db.prepare("DELETE FROM edges WHERE source='backfill'").run();
    let n = 0;

    // 1. asset --instance_of--> entity
    for (const r of db
      .prepare("SELECT instance_id, entity_id FROM asset_instances WHERE entity_id IS NOT NULL AND entity_id <> ''")
      .all() as Array<{ instance_id: string; entity_id: string }>) {
      ins('asset', r.instance_id, 'instance_of', 'entity', r.entity_id, 1.0, now);
      n++;
    }

    // 2. asset --in_domain--> domain
    for (const r of db
      .prepare("SELECT instance_id, domain_id FROM asset_instances WHERE domain_id IS NOT NULL AND domain_id <> ''")
      .all() as Array<{ instance_id: string; domain_id: string }>) {
      ins('asset', r.instance_id, 'in_domain', 'domain', r.domain_id, 1.0, now);
      n++;
    }

    // 3. entity --in_domain--> domain
    for (const r of db
      .prepare('SELECT entity_id, domain_id, confidence FROM entity_domains')
      .all() as Array<{ entity_id: string; domain_id: string; confidence: number | null }>) {
      ins('entity', r.entity_id, 'in_domain', 'domain', r.domain_id, r.confidence ?? 1.0, now);
      n++;
    }

    // 4. aggregator --lists_software--> entity（按软件名归一匹配 entities）
    const nameToId = buildNameIndex(db);
    const seen = new Set<string>();
    for (const a of db
      .prepare("SELECT DISTINCT domain, lists_software FROM aggregators WHERE domain IS NOT NULL AND domain <> ''")
      .all() as Array<{ domain: string; lists_software: string | null }>) {
      if (isPublicSuffixLike(a.domain.toLowerCase())) continue;
      for (const name of parseNames(a.lists_software)) {
        const id = nameToId.get(normalizeEntityName(name));
        if (!id) continue;
        const key = a.domain + '\u0000' + id;
        if (seen.has(key)) continue;
        seen.add(key);
        ins('aggregator', a.domain, 'lists_software', 'entity', id, 1.0, now);
        n++;
      }
    }

    // 5. aggregator --aggregates--> asset（listed_endpoints 按 URL/主机精确挂钩实例）
    const { byUrl, byHost } = buildInstanceIndex(db);
    const seenAgg = new Set<string>();
    for (const a of db
      .prepare(
        "SELECT DISTINCT domain, listed_endpoints FROM aggregators WHERE domain IS NOT NULL AND domain <> '' AND listed_endpoints IS NOT NULL AND listed_endpoints <> '' AND listed_endpoints <> '[]'",
      )
      .all() as Array<{ domain: string; listed_endpoints: string | null }>) {
      if (isPublicSuffixLike(a.domain.toLowerCase())) continue;
      for (const ep of parseNames(a.listed_endpoints)) {
        const norm = endpointNorm(ep);
        if (!norm) continue;
        let ids = byUrl.get(norm);
        let conf = 1.0;
        if (!ids && !norm.includes('/')) {
          // 端点无路径时退而求主机名匹配（置信度略降）
          ids = byHost.get(norm.split(':')[0]);
          conf = 0.8;
        }
        if (!ids) continue;
        for (const id of ids) {
          const k = a.domain + '\u0000' + id;
          if (seenAgg.has(k)) continue;
          seenAgg.add(k);
          ins('aggregator', a.domain, 'aggregates', 'asset', id, conf, now);
          n++;
        }
      }
    }

    return { edges: n };
  })();
}

/** 边主键（不含 source）：用于 first_seen 快照对齐。 */
function edgeKey(sk: string, si: string, rel: string, dk: string, di: string): string {
  return [sk, si, rel, dk, di].join('\u0000');
}

/**
 * 抽取管线增量写高频边（source='extract'，INSERT OR IGNORE 保留首次 first_seen）：
 * asset --instance_of--> entity、asset --in_domain--> domain。
 * 每页抽取即写，新实例无需等重启 applySchema 才进图。低频/需索引的 aggregates/lists_software
 * 仍交给 syncGraph 全量回填。
 */
export function recordInstanceEdges(
  db: DB,
  instanceId: string,
  entityId: string | null,
  domainId: string | null,
): void {
  if (!tableExists(db, 'edges')) return;
  const now = new Date().toISOString();
  const ins = db.prepare(
    `INSERT OR IGNORE INTO edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, source, first_seen)
     VALUES (?, ?, ?, ?, ?, ?, 'extract', ?)`,
  );
  if (entityId) ins.run('asset', instanceId, 'instance_of', 'entity', entityId, 1.0, now);
  if (domainId) ins.run('asset', instanceId, 'in_domain', 'domain', domainId, 1.0, now);
}

/** 软件/硬件类实体的「归一名/别名 → entity_id」索引，供聚合站 lists_software 按名挂钩。 */
function buildNameIndex(db: DB): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of db
    .prepare(
      "SELECT entity_id, canonical, canonical_norm, aliases FROM entities WHERE kind IN ('software','implementation','hardware','product')",
    )
    .all() as Array<{ entity_id: string; canonical: string; canonical_norm: string | null; aliases: string | null }>) {
    const norm = e.canonical_norm || normalizeEntityName(e.canonical);
    if (norm && !map.has(norm)) map.set(norm, e.entity_id);
    for (const alias of parseNames(e.aliases)) {
      const an = normalizeEntityName(alias);
      if (an && !map.has(an)) map.set(an, e.entity_id);
    }
  }
  return map;
}

/** 端点归一：去 scheme/尾斜杠、小写，保留 host[:port][/path]。 */
function endpointNorm(s: string): string {
  return s.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/+$/, '');
}

/** asset_instances 的「归一 URL / 主机名 → instance_id[]」索引，供 listed_endpoints 精确挂钩。 */
function buildInstanceIndex(db: DB): { byUrl: Map<string, string[]>; byHost: Map<string, string[]> } {
  const byUrl = new Map<string, string[]>();
  const byHost = new Map<string, string[]>();
  const push = (m: Map<string, string[]>, k: string, v: string): void => {
    const arr = m.get(k);
    if (arr) arr.push(v);
    else m.set(k, [v]);
  };
  for (const r of db
    .prepare("SELECT instance_id, url, host FROM asset_instances WHERE url IS NOT NULL AND url <> ''")
    .all() as Array<{ instance_id: string; url: string; host: string | null }>) {
    const norm = endpointNorm(r.url);
    if (norm) push(byUrl, norm, r.instance_id);
    const host = (r.host ?? '').trim().toLowerCase();
    if (host) push(byHost, host, r.instance_id);
  }
  return { byUrl, byHost };
}

function parseNames(json: string | null): string[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json) as unknown;
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  } catch {
    return [];
  }
}

function tableExists(db: DB, name: string): boolean {
  const row = db
    .prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name=?")
    .get(name) as { c: number };
  return row.c > 0;
}
