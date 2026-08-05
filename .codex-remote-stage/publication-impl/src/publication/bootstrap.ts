import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { closeDatabase, openReadOnlyDatabase, openWritableDatabase, type SqliteDatabase } from '../storage/database.js';
import { markSearchDirty } from '../storage/index-state.js';
import { maintainSearchIndexes } from './index-maintainer.js';
import { logPublicationError } from './log.js';
import { registerSource, type PublishOptions } from './publisher.js';
import { mergeEntityBundle, mergePageBundle, mergeReferenceBundle, mergeRunSnapshot, type MergeCounts } from './target-writer.js';
import { readEntityBundle, readPageBundle, readReferenceBundle, readRunSnapshot } from './source-reader.js';
import type { PublishContext } from './types.js';

export interface BootstrapOptions extends Pick<PublishOptions, 'sourceDbPath' | 'targetDbPath' | 'sourceId' | 'displayName'> {
  snapshotPath: string;
  dryRun?: boolean;
}

export interface BootstrapResult extends MergeCounts {
  status: 'done' | 'dry_run' | 'failed';
  sourceId: string;
  batchId: string | null;
  toSeq: number;
  pages: number;
  entities: number;
  snapshotPath: string;
  errorClass?: string;
  indexPending?: boolean;
  indexFts?: number;
  indexVec?: number | null;
}

function empty(options: BootstrapOptions, status: BootstrapResult['status']): BootstrapResult {
  return { status, sourceId: options.sourceId, batchId: null, toSeq: 0, pages: 0, entities: 0, snapshotPath: options.snapshotPath, inserted: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0 };
}

function addCounts(total: MergeCounts, next: MergeCounts): void {
  total.inserted += next.inserted;
  total.updated += next.updated;
  total.unchanged += next.unchanged;
  total.skipped += next.skipped;
  total.conflicts += next.conflicts;
}

function acquire(target: SqliteDatabase, sourceId: string, owner: string): boolean {
  try {
    target.prepare('INSERT INTO runtime_locks(scope,owner_run_id,acquired_at) VALUES(?,?,?)').run(`publisher:${sourceId}`, owner, new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

function release(target: SqliteDatabase, sourceId: string, owner: string): void {
  target.prepare('DELETE FROM runtime_locks WHERE scope=? AND owner_run_id=?').run(`publisher:${sourceId}`, owner);
}

export async function bootstrapSource(options: BootstrapOptions): Promise<BootstrapResult> {
  if (!options.sourceDbPath || !options.targetDbPath) throw new Error('sourceDbPath and targetDbPath are required');
  if (resolve(options.sourceDbPath) === resolve(options.targetDbPath)) throw new Error('source and target database paths must differ');
  if (existsSync(options.snapshotPath)) throw new Error(`snapshot path already exists: ${options.snapshotPath}`);
  mkdirSync(dirname(options.snapshotPath), { recursive: true });
  const source = openReadOnlyDatabase(options.sourceDbPath);
  let snapshot: SqliteDatabase | null = null;
  let target: SqliteDatabase | null = null;
  try {
    await source.backup(options.snapshotPath);
    snapshot = openReadOnlyDatabase(options.snapshotPath);
    const integrity = snapshot.pragma('integrity_check') as Array<{ integrity_check: string }>;
    if (integrity[0]?.integrity_check !== 'ok') throw new Error('source backup integrity check failed');
    const pageCount = (snapshot.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n;
    const entityCount = (snapshot.prepare('SELECT COUNT(*) AS n FROM entities').get() as { n: number }).n;
    const maxSeq = (snapshot.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM publish_outbox').get() as { seq: number }).seq;
    const base = empty(options, options.dryRun ? 'dry_run' : 'done');
    base.pages = pageCount;
    base.entities = entityCount;
    base.toSeq = maxSeq;
    if (options.dryRun) return base;

    target = openWritableDatabase(options.targetDbPath);
    registerSource(target, { ...options, sourceDbPath: options.sourceDbPath, targetDbPath: options.targetDbPath });
    target.prepare('UPDATE publish_sources SET last_source_seq=?,last_source_seen_at=?,last_seen_at=? WHERE source_id=?').run(maxSeq, new Date().toISOString(), new Date().toISOString(), options.sourceId);
    const owner = `bootstrap-${options.sourceId}-${Date.now()}`;
    if (!acquire(target, options.sourceId, owner)) return { ...base, status: 'failed', errorClass: 'lock_busy' };
    const batchId = `bootstrap-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.prepare(`INSERT INTO publish_batches(batch_id,source_id,seq_from,seq_to,status,started_at) VALUES(?,?,?,?,?,?)`).run(batchId, options.sourceId, 0, maxSeq, 'running', new Date().toISOString());
    const merged: MergeCounts = { inserted: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0 };
    try {
      const tx = target.transaction(() => {
        const context: PublishContext = { sourceId: options.sourceId, batchId, sourceDb: snapshot as SqliteDatabase, targetDb: target as SqliteDatabase };
        markSearchDirty(target as SqliteDatabase);
        addCounts(merged, mergeReferenceBundle(context, readReferenceBundle(snapshot as SqliteDatabase)));
        const entityRows = snapshot?.prepare('SELECT entity_id FROM entities ORDER BY entity_id').all() as Array<{ entity_id: string }>;
        for (const item of entityRows) {
          const bundle = readEntityBundle(snapshot as SqliteDatabase, item.entity_id);
          if (bundle) addCounts(merged, mergeEntityBundle(context, bundle));
        }
        const pageRows = snapshot?.prepare('SELECT url_hash FROM pages ORDER BY url_hash').all() as Array<{ url_hash: string }>;
        for (const item of pageRows) {
          const bundle = readPageBundle(snapshot as SqliteDatabase, item.url_hash);
          if (bundle) addCounts(merged, mergePageBundle(context, bundle));
        }
        const runRows = snapshot?.prepare('SELECT run_id FROM pipeline_runs WHERE run_id IS NOT NULL ORDER BY started_at').all() as Array<{ run_id: string }>;
        for (const item of runRows) {
          const run = readRunSnapshot(snapshot as SqliteDatabase, item.run_id);
          if (run) addCounts(merged, mergeRunSnapshot(context, run));
        }
        target?.prepare(`UPDATE publish_batches SET status='done',inserted=?,updated=?,unchanged=?,skipped=?,conflicts=?,finished_at=? WHERE batch_id=?`).run(merged.inserted, merged.updated, merged.unchanged, merged.skipped, merged.conflicts, new Date().toISOString(), batchId);
        target?.prepare(`UPDATE publish_watermarks SET last_seq=?,last_published_at=?,last_batch_id=?,consecutive_failures=0,updated_at=? WHERE source_id=?`).run(maxSeq, new Date().toISOString(), batchId, new Date().toISOString(), options.sourceId);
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
        logPublicationError(options.sourceId, 'bootstrap_index_failed', error);
      }
      return { ...base, ...merged, batchId, status: 'done', indexPending, indexFts, indexVec };
    } catch (error) {
      target.prepare("UPDATE publish_batches SET status='failed',error_class='bootstrap_error',error_summary=?,finished_at=? WHERE batch_id=?").run(String((error as Error)?.message ?? error).slice(0, 500), new Date().toISOString(), batchId);
      return { ...base, ...merged, batchId, status: 'failed', errorClass: 'bootstrap_error' };
    } finally {
      release(target, options.sourceId, owner);
    }
  } finally {
    closeDatabase(source);
    if (snapshot) closeDatabase(snapshot);
    if (target) closeDatabase(target);
  }
}
