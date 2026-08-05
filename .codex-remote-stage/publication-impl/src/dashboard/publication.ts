import type { SqliteDatabase } from '../storage/database.js';

export type PublicationHealth = 'healthy' | 'publishing' | 'pending' | 'delayed' | 'unconfigured';

export interface PublicationSourceStatus {
  sourceId: string;
  displayName: string;
  lastSourceSeq: number;
  lastPublishedSeq: number;
  backlog: number;
  lastSuccessAt: string | null;
  lastSourceSeenAt: string | null;
  consecutiveFailures: number;
  latestBatch: { batchId: string; status: string; startedAt: string; finishedAt: string | null; errorClass: string | null } | null;
  runs: Array<{ runId: string; status: string | null; capturedAt: string }>;
  health: PublicationHealth;
}

export interface PublicationStatus {
  generatedAt: string;
  health: PublicationHealth;
  sources: PublicationSourceStatus[];
}

function configured(db: SqliteDatabase): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publish_sources'").get());
}

function sourceHealth(lastSuccessAt: string | null, lastSourceSeenAt: string | null, failures: number, backlog: number): PublicationHealth {
  if (failures >= 3) return 'delayed';
  if (!lastSuccessAt) return backlog > 0 ? 'pending' : 'pending';
  const heartbeat = lastSourceSeenAt ?? lastSuccessAt;
  const age = Date.now() - Date.parse(heartbeat);
  if (Number.isFinite(age) && age > 20 * 60 * 1000) return 'delayed';
  if (backlog > 0) return 'publishing';
  return 'healthy';
}

function worstHealth(values: PublicationHealth[]): PublicationHealth {
  const order: PublicationHealth[] = ['unconfigured', 'delayed', 'pending', 'publishing', 'healthy'];
  return values.sort((left, right) => order.indexOf(left) - order.indexOf(right))[0] ?? 'unconfigured';
}

export function publicationStatus(db: SqliteDatabase): PublicationStatus {
  if (!configured(db)) return { generatedAt: new Date().toISOString(), health: 'unconfigured', sources: [] };
  const sources = db.prepare(
    `SELECT source_id AS sourceId, display_name AS displayName, COALESCE(last_source_seq,0) AS lastSourceSeq,
            COALESCE(last_source_seen_at,last_seen_at) AS lastSourceSeenAt
     FROM publish_sources WHERE enabled=1 ORDER BY display_name, source_id`,
  ).all() as Array<{ sourceId: string; displayName: string; lastSourceSeq: number; lastSourceSeenAt: string | null }>;
  const out = sources.map((source): PublicationSourceStatus => {
    const watermark = db.prepare('SELECT last_seq,last_published_at,consecutive_failures FROM publish_watermarks WHERE source_id=?').get(source.sourceId) as
      | { last_seq: number; last_published_at: string | null; consecutive_failures: number }
      | undefined;
    const batch = db.prepare(
      `SELECT batch_id AS batchId,status,started_at AS startedAt,finished_at AS finishedAt,error_class AS errorClass
       FROM publish_batches WHERE source_id=? ORDER BY started_at DESC LIMIT 1`,
    ).get(source.sourceId) as PublicationSourceStatus['latestBatch'];
    const runs = db.prepare(
      `SELECT run_id AS runId,status,captured_at AS capturedAt FROM published_run_snapshots
       WHERE source_id=? AND captured_at IN (SELECT MAX(captured_at) FROM published_run_snapshots WHERE source_id=? GROUP BY run_id)
       ORDER BY captured_at DESC LIMIT 20`,
    ).all(source.sourceId, source.sourceId) as PublicationSourceStatus['runs'];
    const lastPublishedSeq = Number(watermark?.last_seq ?? 0);
    const backlog = Math.max(0, Number(source.lastSourceSeq ?? 0) - lastPublishedSeq);
    return {
      ...source,
      lastPublishedSeq,
      backlog,
      lastSuccessAt: watermark?.last_published_at ?? null,
      consecutiveFailures: Number(watermark?.consecutive_failures ?? 0),
      latestBatch: batch ?? null,
      runs,
      health: sourceHealth(watermark?.last_published_at ?? null, source.lastSourceSeenAt, Number(watermark?.consecutive_failures ?? 0), backlog),
    };
  });
  return { generatedAt: new Date().toISOString(), health: worstHealth(out.map((source) => source.health)), sources: out };
}
