import type { SqliteDatabase } from '../storage/database.js';
import type {
  EntityBundle,
  OutboxBatch,
  PageBundle,
  PublishEvent,
  ReferenceBundle,
  RunSnapshot,
  SqlRow,
} from './types.js';

export function readOutboxBatch(db: SqliteDatabase, afterSeq: number, limit: number): OutboxBatch {
  const safeLimit = Math.max(1, Math.min(10_000, Math.trunc(limit)));
  const rows = db.prepare(
    `SELECT seq, run_id AS runId, event_type AS eventType, aggregate_key AS aggregateKey, created_at AS createdAt
     FROM publish_outbox WHERE seq > ? ORDER BY seq LIMIT ?`,
  ).all(afterSeq, safeLimit) as Array<PublishEvent>;
  const toSeq = rows.at(-1)?.seq ?? afterSeq;
  const maxSeq = (db.prepare('SELECT COALESCE(MAX(seq), ?) AS maxSeq FROM publish_outbox').get(afterSeq) as { maxSeq: number }).maxSeq;
  const backlog = (db.prepare('SELECT COUNT(*) AS count FROM publish_outbox WHERE seq > ?').get(toSeq) as { count: number }).count;
  return { events: rows, fromSeq: afterSeq, toSeq, maxSeq, backlog };
}

export function compactPublishEvents(events: readonly PublishEvent[]): PublishEvent[] {
  const latest = new Map<string, PublishEvent>();
  for (const event of events) latest.set(`${event.eventType}:${event.aggregateKey}`, event);
  return [...latest.values()].sort((left, right) => left.seq - right.seq);
}

function rows(db: SqliteDatabase, sql: string, ...params: unknown[]): SqlRow[] {
  return db.prepare(sql).all(...params) as SqlRow[];
}

function row(db: SqliteDatabase, sql: string, ...params: unknown[]): SqlRow | null {
  return (db.prepare(sql).get(...params) as SqlRow | undefined) ?? null;
}

export function readPageBundle(db: SqliteDatabase, urlHash: string): PageBundle | null {
  const page = row(db, 'SELECT * FROM pages WHERE url_hash = ?', urlHash);
  if (!page) return null;
  return {
    page,
    links: rows(db, 'SELECT * FROM links WHERE from_url_hash = ? ORDER BY to_url', urlHash),
    labels: rows(db, 'SELECT * FROM page_labels WHERE url_hash = ? ORDER BY provider', urlHash),
    extraction: row(db, 'SELECT * FROM page_extractions WHERE url_hash = ?', urlHash),
    pageEntities: rows(db, 'SELECT * FROM page_entities WHERE url_hash = ? ORDER BY entity_id', urlHash),
    aggregator: row(db, 'SELECT * FROM aggregators WHERE url_hash = ?', urlHash),
    aggregatorSummary: row(db, 'SELECT * FROM aggregator_summaries WHERE url_hash = ?', urlHash),
  };
}

export function readEntityBundle(db: SqliteDatabase, entityId: string): EntityBundle | null {
  const entity = row(db, 'SELECT * FROM entities WHERE entity_id = ?', entityId);
  if (!entity) return null;
  return {
    entity,
    aliases: rows(db, 'SELECT * FROM entity_aliases WHERE entity_id = ? ORDER BY alias_norm', entityId),
    pageEntities: rows(db, 'SELECT * FROM page_entities WHERE entity_id = ? ORDER BY url_hash', entityId),
    domains: rows(db, 'SELECT * FROM entity_domains WHERE entity_id = ? ORDER BY domain_id', entityId),
    instances: rows(db, 'SELECT * FROM asset_instances WHERE entity_id = ? ORDER BY instance_id', entityId),
    githubRepo: row(db, 'SELECT * FROM github_repos WHERE entity_id = ?', entityId),
    protocolSummary: row(db, 'SELECT * FROM protocol_summaries WHERE entity_id = ?', entityId),
    domainSummaries: rows(db, 'SELECT * FROM entity_domain_summaries WHERE entity_id = ? ORDER BY domain_id', entityId),
  };
}

export function readReferenceBundle(db: SqliteDatabase): ReferenceBundle {
  return {
    domains: rows(db, 'SELECT * FROM domains ORDER BY domain_id'),
    categories: rows(db, 'SELECT * FROM categories ORDER BY kind, domain_id, category_slug'),
    domainLabels: rows(db, 'SELECT * FROM domain_labels ORDER BY domain, provider'),
  };
}

export function readRunSnapshot(db: SqliteDatabase, runId: string): RunSnapshot | null {
  const run = row(db, 'SELECT * FROM pipeline_runs WHERE run_id = ?', runId);
  if (!run) return null;
  const cost = row(
    db,
    `SELECT COALESCE(SUM(CASE WHEN kind IN ('llm','agent') OR (kind IS NULL AND bucket <> 'serper') THEN cost_usd ELSE 0 END), 0) AS llm_usd,
            COALESCE(SUM(CASE WHEN kind='serper' OR (kind IS NULL AND bucket='serper') THEN tokens_in ELSE 0 END), 0) AS serper_calls
     FROM llm_spend`,
  );
  return {
    ...run,
    llm_usd: Number(cost?.llm_usd ?? 0),
    serper_calls: Number(cost?.serper_calls ?? 0),
  } as RunSnapshot;
}
