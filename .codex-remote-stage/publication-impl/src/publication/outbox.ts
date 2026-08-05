import type { SqliteDatabase } from '../storage/database.js';

export type PublishEventType = 'page_bundle' | 'entity_bundle' | 'reference_data' | 'run_snapshot';

function hasOutbox(db: SqliteDatabase): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_outbox'").get());
}

export function publicationOutboxEnabled(db: SqliteDatabase): boolean {
  if (!hasOutbox(db)) return false;
  const row = db.prepare("SELECT value FROM publication_settings WHERE key='outbox_enabled'").get() as
    | { value: string }
    | undefined;
  return row?.value !== '0';
}

export function currentPipelineRunId(db: SqliteDatabase): string | null {
  const row = db.prepare(
    `SELECT run_id FROM pipeline_runs
     WHERE status='running' AND run_id IS NOT NULL
     ORDER BY started_at DESC LIMIT 1`,
  ).get() as { run_id: string } | undefined;
  return row?.run_id ?? null;
}

export function enqueuePublishEvent(
  db: SqliteDatabase,
  eventType: PublishEventType,
  aggregateKey: string,
  runId: string | null = currentPipelineRunId(db),
  createdAt = new Date().toISOString(),
): number | null {
  const key = aggregateKey.trim();
  if (!key) throw new Error('publication aggregate key must not be empty');
  if (!publicationOutboxEnabled(db)) return null;
  const result = db.prepare(
    `INSERT INTO publish_outbox (run_id, event_type, aggregate_key, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(runId, eventType, key, createdAt);
  return Number(result.lastInsertRowid);
}
