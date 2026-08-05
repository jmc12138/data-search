import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { closeDatabase, openReadOnlyDatabase, openWritableDatabase, type SqliteDatabase } from '../storage/database.js';
import { markSearchDirty } from '../storage/index-state.js';
import { sourcePathFingerprint } from './keys.js';
import { logPublicationBatch, logPublicationError } from './log.js';
import { mergeEntityBundle, mergePageBundle, mergeReferenceBundle, mergeRunSnapshot, type MergeCounts } from './target-writer.js';
import { maintainSearchIndexes } from './index-maintainer.js';
import { compactPublishEvents, readEntityBundle, readOutboxBatch, readPageBundle, readReferenceBundle, readRunSnapshot } from './source-reader.js';
import type { PublishContext, PublishEvent } from './types.js';

export interface PublishOptions {
  sourceDbPath?: string;
  targetDbPath?: string;
  sourceId: string;
  displayName: string;
  batchSize?: number;
  dryRun?: boolean;
  sourceDb?: SqliteDatabase;
  targetDb?: SqliteDatabase;
}

export interface PublishResult {
  status: 'done' | 'empty' | 'dry_run' | 'lock_busy' | 'failed';
  sourceId: string;
  batchId: string | null;
  fromSeq: number;
  toSeq: number;
  backlog: number;
  events: number;
  compacted: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  conflicts: number;
  durationMs: number;
  indexPending?: boolean;
  indexFts?: number;
  indexVec?: number | null;
  errorClass?: string;
}

function emptyResult(sourceId: string, status: PublishResult['status'], startedAt: number): PublishResult {
  return { status, sourceId, batchId: null, fromSeq: 0, toSeq: 0, backlog: 0, events: 0, compacted: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, durationMs: Date.now() - startedAt };
}

function addCounts(total: MergeCounts, next: MergeCounts): void {
  total.inserted += next.inserted;
  total.updated += next.updated;
  total.unchanged += next.unchanged;
  total.skipped += next.skipped;
  total.conflicts += next.conflicts;
}

function openConnections(options: PublishOptions): { source: SqliteDatabase; target: SqliteDatabase; close: () => void } {
  if (options.sourceDb && options.targetDb) return { source: options.sourceDb, target: options.targetDb, close: () => undefined };
  if (!options.sourceDbPath || !options.targetDbPath) throw new Error('sourceDbPath and targetDbPath are required');
  if (resolve(options.sourceDbPath) === resolve(options.targetDbPath)) throw new Error('source and target database paths must differ');
  const source = openReadOnlyDatabase(options.sourceDbPath);
  try {
    const target = openWritableDatabase(options.targetDbPath);
    return { source, target, close: () => { closeDatabase(source); closeDatabase(target); } };
  } catch (error) {
    closeDatabase(source);
    throw error;
  }
}

export function registerSource(target: SqliteDatabase, options: PublishOptions): void {
  const fingerprint = sourcePathFingerprint(options.sourceDbPath ?? options.sourceId);
  const existing = target.prepare('SELECT path_fingerprint FROM publish_sources WHERE source_id=?').get(options.sourceId) as { path_fingerprint: string } | undefined;
  if (existing && existing.path_fingerprint !== fingerprint) throw new Error('source_id is already registered for another source path');
  target.prepare(
    `INSERT INTO publish_sources(source_id,display_name,path_fingerprint,enabled,created_at,last_seen_at)
     VALUES(?,?,?,1,?,?)
     ON CONFLICT(source_id) DO UPDATE SET display_name=excluded.display_name,enabled=1,last_seen_at=excluded.last_seen_at`,
  ).run(options.sourceId, options.displayName, fingerprint, new Date().toISOString(), new Date().toISOString());
  target.prepare(
    `INSERT INTO publish_watermarks(source_id,last_seq,updated_at) VALUES(?,0,?)
     ON CONFLICT(source_id) DO NOTHING`,
  ).run(options.sourceId, new Date().toISOString());
  target.prepare("UPDATE publication_settings SET value='0', updated_at=? WHERE key='outbox_enabled'").run(new Date().toISOString());
}

function watermark(target: SqliteDatabase, sourceId: string): number {
  return Number((target.prepare('SELECT last_seq FROM publish_watermarks WHERE source_id=?').get(sourceId) as { last_seq: number }).last_seq);
}

function acquireLock(target: SqliteDatabase, sourceId: string, owner: string): boolean {
  try {
    target.prepare('INSERT INTO runtime_locks(scope,owner_run_id,acquired_at) VALUES(?,?,?)').run(`publisher:${sourceId}`, owner, new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

function releaseLock(target: SqliteDatabase, sourceId: string, owner: string): void {
  target.prepare('DELETE FROM runtime_locks WHERE scope=? AND owner_run_id=?').run(`publisher:${sourceId}`, owner);
}

function mergeEvent(ctx: PublishContext, event: PublishEvent, counts: MergeCounts): void {
  if (event.eventType === 'page_bundle') {
    const bundle = readPageBundle(ctx.sourceDb, event.aggregateKey);
    if (!bundle) { counts.skipped++; return; }
    addCounts(counts, mergePageBundle(ctx, bundle));
    return;
  }
  if (event.eventType === 'entity_bundle') {
    const bundle = readEntityBundle(ctx.sourceDb, event.aggregateKey);
    if (!bundle) { counts.skipped++; return; }
    addCounts(counts, mergeEntityBundle(ctx, bundle));
    return;
  }
  if (event.eventType === 'reference_data') {
    addCounts(counts, mergeReferenceBundle(ctx, readReferenceBundle(ctx.sourceDb)));
    return;
  }
  const snapshot = readRunSnapshot(ctx.sourceDb, event.aggregateKey);
  if (!snapshot) { counts.skipped++; return; }
  addCounts(counts, mergeRunSnapshot(ctx, snapshot));
}

export async function publishOnce(options: PublishOptions): Promise<PublishResult> {
  const started = Date.now();
  const safeBatchSize = Math.max(1, Math.min(10_000, Math.trunc(options.batchSize ?? 500)));
  let connections: ReturnType<typeof openConnections> | null = null;
  try {
    connections = openConnections(options);
    const { source, target } = connections;
    if (!options.dryRun) registerSource(target, options);
    const owner = options.dryRun ? null : `publisher-${randomUUID()}`;
    if (owner && !acquireLock(target, options.sourceId, owner)) {
      const result = { ...emptyResult(options.sourceId, 'lock_busy', started) };
      logPublicationBatch(result);
      return result;
    }
    try {
      const afterSeq = options.dryRun ? 0 : watermark(target, options.sourceId);
      const batch = readOutboxBatch(source, afterSeq, safeBatchSize);
      const events = compactPublishEvents(batch.events);
      if (!options.dryRun) {
        target.prepare('UPDATE publish_sources SET last_source_seq=?,last_source_seen_at=?,last_seen_at=? WHERE source_id=?').run(batch.maxSeq, new Date().toISOString(), new Date().toISOString(), options.sourceId);
      }
      if (!batch.events.length) {
        const result = { ...emptyResult(options.sourceId, options.dryRun ? 'dry_run' : 'empty', started), fromSeq: afterSeq, toSeq: afterSeq, backlog: batch.backlog };
        logPublicationBatch(result);
        return result;
      }
      if (options.dryRun) {
        const result = { ...emptyResult(options.sourceId, 'dry_run', started), fromSeq: afterSeq, toSeq: batch.toSeq, backlog: batch.backlog, events: batch.events.length, compacted: events.length };
        logPublicationBatch(result);
        return result;
      }
      const batchId = randomUUID();
      target.prepare(
        `INSERT INTO publish_batches(batch_id,source_id,seq_from,seq_to,status,events_read,events_compacted,started_at)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(batchId, options.sourceId, afterSeq + 1, batch.toSeq, 'running', batch.events.length, events.length, new Date().toISOString());
      const merged = { inserted: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0 } satisfies MergeCounts;
      try {
        const tx = target.transaction(() => {
          const context: PublishContext = { sourceId: options.sourceId, batchId, sourceDb: source, targetDb: target };
          markSearchDirty(target);
          for (const event of events) mergeEvent(context, event, merged);
          target.prepare(
            `UPDATE publish_batches SET status='done',inserted=?,updated=?,unchanged=?,skipped=?,conflicts=?,finished_at=?,duration_ms=? WHERE batch_id=?`,
          ).run(merged.inserted, merged.updated, merged.unchanged, merged.skipped, merged.conflicts, new Date().toISOString(), Date.now() - started, batchId);
          target.prepare(
            `UPDATE publish_watermarks SET last_seq=?,last_published_at=?,last_batch_id=?,consecutive_failures=0,updated_at=? WHERE source_id=?`,
          ).run(batch.toSeq, new Date().toISOString(), batchId, new Date().toISOString(), options.sourceId);
        });
        tx();
        let indexPending = false;
        let indexFts: number | undefined;
        let indexVec: number | null | undefined;
        try {
          const index = await maintainSearchIndexes(target);
          indexFts = index.fts;
          indexVec = index.vec;
        } catch (error) {
          indexPending = true;
          target.prepare("UPDATE publish_batches SET status='index_pending',error_class='index_failed',error_summary=? WHERE batch_id=?").run(String((error as Error)?.message ?? error).slice(0, 500), batchId);
          logPublicationError(options.sourceId, 'index_failed', error);
        }
        const result: PublishResult = { status: 'done', sourceId: options.sourceId, batchId, fromSeq: afterSeq, toSeq: batch.toSeq, backlog: batch.backlog, events: batch.events.length, compacted: events.length, ...merged, durationMs: Date.now() - started, indexPending, indexFts, indexVec };
        logPublicationBatch(result);
        return result;
      } catch (error) {
        target.prepare("UPDATE publish_batches SET status='failed',error_class='business_error',error_summary=?,finished_at=?,duration_ms=? WHERE batch_id=?").run(String((error as Error)?.message ?? error).slice(0, 500), new Date().toISOString(), Date.now() - started, batchId);
        target.prepare('UPDATE publish_watermarks SET consecutive_failures=consecutive_failures+1,updated_at=? WHERE source_id=?').run(new Date().toISOString(), options.sourceId);
        logPublicationError(options.sourceId, 'business_error', error);
        const result: PublishResult = { status: 'failed', sourceId: options.sourceId, batchId, fromSeq: afterSeq, toSeq: batch.toSeq, backlog: batch.backlog, events: batch.events.length, compacted: events.length, ...merged, durationMs: Date.now() - started, errorClass: 'business_error' };
        logPublicationBatch(result);
        return result;
      }
    } catch (error) {
      throw error;
    } finally {
      if (owner) releaseLock(target, options.sourceId, owner);
    }
  } catch (error) {
    logPublicationError(options.sourceId, 'source_or_target_unavailable', error);
    const result = { ...emptyResult(options.sourceId, 'failed', started), errorClass: 'source_or_target_unavailable' };
    logPublicationBatch(result);
    return result;
  } finally {
    connections?.close();
  }
}

export async function publishUntilDrained(options: PublishOptions): Promise<PublishResult[]> {
  const results: PublishResult[] = [];
  for (;;) {
    const result = await publishOnce(options);
    results.push(result);
    if (result.status !== 'done' || result.backlog <= 0) return results;
  }
}
