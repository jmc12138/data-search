import Database from 'better-sqlite3';
import type { LabelProvider } from '../llm.js';

type DB = InstanceType<typeof Database>;

export interface PageLabelRollupRow {
  provider: string;
  domain: string | null;
  is_asset: number;
  asset_type: string | null;
  is_discovery: number;
  discovery_type: string | null;
  role: string | null;
  entity_name: string | null;
  confidence: number | null;
}

export interface DomainLabelRollup {
  domain: string;
  provider: string;
  pages: number;
  is_asset: number;
  asset_types: string;
  is_discovery: number;
  discovery_types: string;
  role_types: string;
  entity_names: string;
  avg_confidence: number;
  updated_at: string;
}

export function aggregateDomainLabels(
  rows: readonly PageLabelRollupRow[],
  updatedAt = new Date().toISOString(),
): DomainLabelRollup[] {
  interface Agg {
    provider: string;
    domain: string;
    pages: number;
    isAsset: boolean;
    assetTypes: Set<string>;
    isDiscovery: boolean;
    discoveryTypes: Set<string>;
    roleTypes: Set<string>;
    entityNames: Set<string>;
    confSum: number;
    confN: number;
  }
  const byKey = new Map<string, Agg>();
  for (const row of rows) {
    if (!row.domain) continue;
    const key = `${row.provider}\u0000${row.domain}`;
    let aggregate = byKey.get(key);
    if (!aggregate) {
      aggregate = {
        provider: row.provider,
        domain: row.domain,
        pages: 0,
        isAsset: false,
        assetTypes: new Set(),
        isDiscovery: false,
        discoveryTypes: new Set(),
        roleTypes: new Set(),
        entityNames: new Set(),
        confSum: 0,
        confN: 0,
      };
      byKey.set(key, aggregate);
    }
    aggregate.pages += 1;
    aggregate.isAsset ||= Boolean(row.is_asset);
    aggregate.isDiscovery ||= Boolean(row.is_discovery);
    if (row.asset_type) aggregate.assetTypes.add(row.asset_type);
    if (row.discovery_type) aggregate.discoveryTypes.add(row.discovery_type);
    if (row.role) aggregate.roleTypes.add(row.role);
    if (row.entity_name?.trim()) aggregate.entityNames.add(row.entity_name.trim());
    if (typeof row.confidence === 'number') {
      aggregate.confSum += row.confidence;
      aggregate.confN += 1;
    }
  }
  return [...byKey.values()].map((aggregate) => ({
    domain: aggregate.domain,
    provider: aggregate.provider,
    pages: aggregate.pages,
    is_asset: aggregate.isAsset ? 1 : 0,
    asset_types: JSON.stringify([...aggregate.assetTypes].sort()),
    is_discovery: aggregate.isDiscovery ? 1 : 0,
    discovery_types: JSON.stringify([...aggregate.discoveryTypes].sort()),
    role_types: JSON.stringify([...aggregate.roleTypes].sort()),
    entity_names: JSON.stringify([...aggregate.entityNames].sort()),
    avg_confidence: aggregate.confN
      ? aggregate.confSum / aggregate.confN
      : 0,
    updated_at: updatedAt,
  }));
}

export function rollupDomainLabels(
  db: DB,
  providers?: readonly LabelProvider[],
): number {
  const filter = providers?.length
    ? `WHERE l.provider IN (${providers.map(() => '?').join(',')}) AND p.domain IS NOT NULL`
    : 'WHERE p.domain IS NOT NULL';
  const rows = db
    .prepare(
      `SELECT l.provider, p.domain, l.is_asset, l.asset_type, l.is_discovery, l.discovery_type,
              l.role, l.entity_name, l.confidence
       FROM page_labels l JOIN pages p ON p.url_hash = l.url_hash
       ${filter}`,
    )
    .all(...(providers ?? [])) as PageLabelRollupRow[];
  const rollups = aggregateDomainLabels(rows);
  const upsert = db.prepare(
    `INSERT INTO domain_labels (domain, provider, pages, is_asset, asset_types, is_discovery,
                                discovery_types, role_types, entity_names, avg_confidence, updated_at)
     VALUES (@domain, @provider, @pages, @is_asset, @asset_types, @is_discovery,
             @discovery_types, @role_types, @entity_names, @avg_confidence, @updated_at)
     ON CONFLICT(domain, provider) DO UPDATE SET
       pages=excluded.pages, is_asset=excluded.is_asset, asset_types=excluded.asset_types,
       is_discovery=excluded.is_discovery, discovery_types=excluded.discovery_types,
       role_types=excluded.role_types, entity_names=excluded.entity_names,
       avg_confidence=excluded.avg_confidence, updated_at=excluded.updated_at`,
  );
  db.transaction(() => {
    for (const rollup of rollups) upsert.run(rollup);
  })();
  return rollups.length;
}
