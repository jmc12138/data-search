import type { SqliteDatabase } from '../storage/database.js';
import { enqueuePublishEvent, type PublishEventType } from './outbox.js';

export interface MissingPublicationEvent {
  eventType: PublishEventType;
  aggregateKey: string;
}

export function findMissingPublicationEvents(db: SqliteDatabase, since: string): MissingPublicationEvent[] {
  const pageRows = db.prepare(
    `SELECT p.url_hash AS aggregateKey FROM pages p
     WHERE p.fetched_at >= ? AND NOT EXISTS
       (SELECT 1 FROM publish_outbox o WHERE o.event_type='page_bundle' AND o.aggregate_key=p.url_hash)`,
  ).all(since) as Array<{ aggregateKey: string }>;
  const entityRows = db.prepare(
    `SELECT e.entity_id AS aggregateKey FROM entities e
     WHERE COALESCE(e.updated_at,'') >= ? AND NOT EXISTS
       (SELECT 1 FROM publish_outbox o WHERE o.event_type='entity_bundle' AND o.aggregate_key=e.entity_id)`,
  ).all(since) as Array<{ aggregateKey: string }>;
  const instanceRows = db.prepare(
    `SELECT DISTINCT i.entity_id AS aggregateKey FROM asset_instances i
     WHERE i.updated_at >= ? AND i.entity_id IS NOT NULL AND NOT EXISTS
       (SELECT 1 FROM publish_outbox o WHERE o.event_type='entity_bundle' AND o.aggregate_key=i.entity_id)`,
  ).all(since) as Array<{ aggregateKey: string }>;
  return [
    ...pageRows.map((row) => ({ eventType: 'page_bundle' as const, aggregateKey: row.aggregateKey })),
    ...entityRows.map((row) => ({ eventType: 'entity_bundle' as const, aggregateKey: row.aggregateKey })),
    ...instanceRows.map((row) => ({ eventType: 'entity_bundle' as const, aggregateKey: row.aggregateKey })),
  ];
}

export function repairMissingPublicationEvents(db: SqliteDatabase, missing: readonly MissingPublicationEvent[]): number {
  let repaired = 0;
  for (const event of missing) {
    if (enqueuePublishEvent(db, event.eventType, event.aggregateKey) != null) repaired++;
  }
  return repaired;
}
