import type { PublishResult } from './publisher.js';
import type { BootstrapResult } from './bootstrap.js';

export function logPublicationBatch(result: PublishResult): void {
  const safe = {
    status: result.status,
    source_id: result.sourceId,
    batch_id: result.batchId ?? null,
    from_seq: result.fromSeq,
    to_seq: result.toSeq,
    backlog: result.backlog,
    events: result.events,
    compacted: result.compacted,
    inserted: result.inserted,
    updated: result.updated,
    unchanged: result.unchanged,
    skipped: result.skipped,
    conflicts: result.conflicts,
    index_pending: result.indexPending ?? false,
    index_fts: result.indexFts ?? null,
    index_vec: result.indexVec ?? null,
    duration_ms: result.durationMs,
    error_class: result.errorClass ?? null,
  };
  console.log(`[publication.batch] ${JSON.stringify(safe)}`);
}

export function logPublicationError(sourceId: string, errorClass: string, error: unknown): void {
  console.error(`[publication.error] ${JSON.stringify({ source_id: sourceId, error_class: errorClass, message: String((error as Error)?.message ?? error).slice(0, 500) })}`);
}

export function logPublicationBootstrap(result: BootstrapResult): void {
  console.log(`[publication.bootstrap] ${JSON.stringify({
    status: result.status,
    source_id: result.sourceId,
    batch_id: result.batchId,
    to_seq: result.toSeq,
    pages: result.pages,
    entities: result.entities,
    inserted: result.inserted,
    updated: result.updated,
    unchanged: result.unchanged,
    skipped: result.skipped,
    conflicts: result.conflicts,
    index_pending: result.indexPending ?? false,
    index_fts: result.indexFts ?? null,
    index_vec: result.indexVec ?? null,
    error_class: result.errorClass ?? null,
  })}`);
}
