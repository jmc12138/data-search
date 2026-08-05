import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase, type SqliteDatabase } from '../src/storage/database.js';
import { compactPublishEvents, readEntityBundle, readOutboxBatch, readPageBundle, readReferenceBundle, readRunSnapshot } from '../src/publication/source-reader.js';
import type { PublishEvent } from '../src/publication/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openTestDatabase(): SqliteDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-reader-'));
  tempDirs.push(dir);
  const db = openWritableDatabase(join(dir, 'source.sqlite'));
  db.prepare('DELETE FROM publish_outbox').run();
  return db;
}

describe('publication source reader', () => {
  it('reads a bounded outbox range and reports the unconsumed backlog', () => {
    const db = openTestDatabase();
    const insert = db.prepare("INSERT INTO publish_outbox (event_type, aggregate_key, created_at) VALUES ('page_bundle', ?, ?)");
    const first = insert.run('p1', '2026-08-04T00:00:01.000Z');
    const second = insert.run('p2', '2026-08-04T00:00:02.000Z');
    insert.run('p3', '2026-08-04T00:00:03.000Z');

    const batch = readOutboxBatch(db, Number(first.lastInsertRowid), 1);
    expect(batch.events.map((event) => event.aggregateKey)).toEqual(['p2']);
    expect(batch.fromSeq).toBe(Number(first.lastInsertRowid));
    expect(batch.toSeq).toBe(Number(second.lastInsertRowid));
    expect(batch.maxSeq).toBe(Number(second.lastInsertRowid) + 1);
    expect(batch.backlog).toBe(1);
    closeDatabase(db);
  });

  it('compacts duplicate aggregates to the newest event while keeping sequence order', () => {
    const events: PublishEvent[] = [
      { seq: 1, runId: null, eventType: 'page_bundle', aggregateKey: 'p1', createdAt: '2026-08-04T00:00:01.000Z' },
      { seq: 2, runId: null, eventType: 'entity_bundle', aggregateKey: 'e1', createdAt: '2026-08-04T00:00:02.000Z' },
      { seq: 3, runId: null, eventType: 'page_bundle', aggregateKey: 'p1', createdAt: '2026-08-04T00:00:03.000Z' },
      { seq: 4, runId: null, eventType: 'page_bundle', aggregateKey: 'p2', createdAt: '2026-08-04T00:00:04.000Z' },
    ];

    expect(compactPublishEvents(events)).toEqual([events[1], events[2], events[3]]);
  });

  it('reads page, entity, reference, and run bundles from one source snapshot', () => {
    const db = openTestDatabase();
    db.prepare("INSERT INTO pages (url_hash, url, normalized_url, status, text, fetched_at) VALUES ('p1', 'https://example.test', 'https://example.test/', 'ok', 'body', '2026-08-04T00:00:00.000Z')").run();
    db.prepare("INSERT INTO links (from_url_hash, to_url) VALUES ('p1', 'https://linked.test')").run();
    db.prepare("INSERT INTO entities (entity_id, canonical, kind, canonical_norm) VALUES ('e1', 'HydroNet', 'software', 'hydronet')").run();
    db.prepare("INSERT INTO page_entities (url_hash, entity_id, kind) VALUES ('p1', 'e1', 'software')").run();
    db.prepare("INSERT INTO domains (domain_id, name_zh) VALUES ('reader_domain', '读取领域')").run();
    db.prepare("INSERT INTO pipeline_runs (started_at, run_id, status, note) VALUES ('2026-08-04T00:00:00.000Z', 'run-1', 'running', 'test')").run();

    expect(readPageBundle(db, 'p1')).toMatchObject({ page: { url_hash: 'p1', status: 'ok' }, links: [{ to_url: 'https://linked.test' }] });
    expect(readEntityBundle(db, 'e1')).toMatchObject({ entity: { entity_id: 'e1', canonical: 'HydroNet' } });
    expect(readReferenceBundle(db).domains).toEqual(expect.arrayContaining([expect.objectContaining({ domain_id: 'reader_domain' })]));
    expect(readRunSnapshot(db, 'run-1')).toMatchObject({ run_id: 'run-1', status: 'running' });
    closeDatabase(db);
  });
});
