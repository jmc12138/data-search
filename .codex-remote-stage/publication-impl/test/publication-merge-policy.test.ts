import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase, type SqliteDatabase } from '../src/storage/database.js';
import {
  decidePageMerge,
  decideTimestampedMerge,
  mergeNonEmptyFields,
  summarizeForHistory,
} from '../src/publication/merge-policy.js';
import { recordConflict, recordPublishMap, recordPublishedHistory } from '../src/publication/audit.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openTestDatabase(): SqliteDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-policy-'));
  tempDirs.push(dir);
  return openWritableDatabase(join(dir, 'target.sqlite'));
}

describe('publication merge policy', () => {
  it('accepts newer successful pages and rejects failed or empty pages', () => {
    const existing = { status: 'ok', text: 'old', content_hash: 'old', fetched_at: '2026-08-04T00:00:00.000Z' };
    expect(decidePageMerge(existing, { status: 'ok', text: 'new', content_hash: 'new', fetched_at: '2026-08-04T00:01:00.000Z' }).action).toBe('update');
    expect(decidePageMerge(existing, { status: 'failed', text: 'error', fetched_at: '2026-08-04T00:02:00.000Z' }).action).toBe('skip');
    expect(decidePageMerge(existing, { status: 'ok', text: '   ', fetched_at: '2026-08-04T00:02:00.000Z' }).action).toBe('skip');
    expect(decidePageMerge(existing, { status: 'ok', text: 'old', content_hash: 'old', fetched_at: '2026-08-04T00:00:00.000Z' }).action).toBe('unchanged');
    expect(decidePageMerge(existing, { status: 'ok', text: 'stale', content_hash: 'stale', fetched_at: '2026-08-03T23:59:00.000Z' }).reason).toBe('stale_source');
  });

  it('does not publish an invalid page as a new business record', () => {
    expect(decidePageMerge(null, { status: 'failed', text: null, fetched_at: '2026-08-04T00:00:00.000Z' }).action).toBe('skip');
    expect(decidePageMerge(null, { status: 'ok', text: 'valid', fetched_at: '2026-08-04T00:00:00.000Z' }).action).toBe('insert');
  });

  it('keeps target non-empty values when incoming metadata is empty', () => {
    expect(mergeNonEmptyFields({ title: 'Existing', summary: 'Summary', count: 4 }, { title: '', summary: null, count: 0 })).toEqual({
      title: 'Existing',
      summary: 'Summary',
      count: 0,
    });
  });

  it('uses business timestamps for summaries and records stale conflicts', () => {
    expect(decideTimestampedMerge({ fetched_at: '2026-08-04T00:02:00.000Z' }, { fetched_at: '2026-08-04T00:01:00.000Z' }, 'fetched_at')).toEqual({
      action: 'conflict',
      reason: 'target_newer',
    });
    expect(decideTimestampedMerge(null, { fetched_at: null }, 'fetched_at').action).toBe('insert');
  });

  it('summarizes history without retaining page正文', () => {
    const summary = summarizeForHistory({ url_hash: 'p1', status: 'ok', text: 'secret page正文', content_hash: 'abc', text_len: 12, fetched_at: '2026-08-04T00:00:00.000Z' });
    expect(summary).toContain('abc');
    expect(summary).not.toContain('secret page正文');
  });

  it('writes source mappings, replacement history, and conflicts in the target transaction', () => {
    const db = openTestDatabase();
    db.prepare("INSERT INTO publish_sources (source_id, display_name, path_fingerprint, created_at) VALUES ('source-1', 'Underwater', 'fp', '2026-08-04T00:00:00.000Z')").run();
    db.prepare("INSERT INTO publish_batches (batch_id, source_id, seq_from, seq_to, status, started_at) VALUES ('batch-1', 'source-1', 1, 2, 'running', '2026-08-04T00:00:00.000Z')").run();
    recordPublishMap(db, { sourceId: 'source-1', tableName: 'pages', sourceKey: 'p1', targetKey: 'p1', sourceUpdatedAt: '2026-08-04T00:01:00.000Z', contentHash: 'new', batchId: 'batch-1', publishedAt: '2026-08-04T00:01:00.000Z' });
    recordPublishedHistory(db, { tableName: 'pages', targetKey: 'p1', oldContentHash: 'old', newContentHash: 'new', oldSourceId: 'legacy-main', newSourceId: 'source-1', oldBusinessAt: '2026-08-04T00:00:00.000Z', newBusinessAt: '2026-08-04T00:01:00.000Z', valueSummary: '{"status":"ok"}', batchId: 'batch-1', createdAt: '2026-08-04T00:01:00.000Z' });
    recordConflict(db, { sourceId: 'source-1', tableName: 'entities', sourceKey: 'e1', targetKey: 'e2', conflictType: 'identity_conflict', fieldSummary: '{"alias":"hydronet"}', batchId: 'batch-1', createdAt: '2026-08-04T00:01:00.000Z' });

    expect((db.prepare('SELECT COUNT(*) AS n FROM publish_record_map').get() as { n: number }).n).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM published_record_history').get() as { n: number }).n).toBe(1);
    expect((db.prepare('SELECT conflict_type FROM publish_conflicts').get() as { conflict_type: string }).conflict_type).toBe('identity_conflict');
    closeDatabase(db);
  });
});
