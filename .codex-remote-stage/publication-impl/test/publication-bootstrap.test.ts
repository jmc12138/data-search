import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase } from '../src/storage/database.js';
import { bootstrapSource } from '../src/publication/bootstrap.js';
import { findMissingPublicationEvents, repairMissingPublicationEvents } from '../src/publication/consistency.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function paths(): { dir: string; source: string; target: string; snapshot: string } {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-bootstrap-'));
  tempDirs.push(dir);
  return { dir, source: join(dir, 'source.sqlite'), target: join(dir, 'target.sqlite'), snapshot: join(dir, 'source-backup.sqlite') };
}

describe('publication bootstrap', () => {
  it('backs up a source, publishes existing business data, and records the captured watermark', async () => {
    const p = paths();
    const source = openWritableDatabase(p.source);
    source.prepare('DELETE FROM publish_outbox').run();
    source.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('p1','https://example.test','https://example.test/','ok','historical','2026-08-04T00:00:00.000Z','h1')").run();
    source.prepare("INSERT INTO entities (entity_id,canonical,canonical_norm,kind) VALUES ('e1','HydroNet','hydronet','software')").run();
    const maxSeq = (source.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM publish_outbox').get() as { seq: number }).seq;
    closeDatabase(source);

    const result = await bootstrapSource({ sourceDbPath: p.source, targetDbPath: p.target, snapshotPath: p.snapshot, sourceId: 'source-1', displayName: 'Underwater' });

    expect(result.status).toBe('done');
    expect(result.toSeq).toBe(maxSeq);
    const target = openWritableDatabase(p.target);
    expect((target.prepare("SELECT text FROM pages WHERE url_hash='p1'").get() as { text: string }).text).toBe('historical');
    expect((target.prepare("SELECT canonical FROM entities WHERE entity_id='e1'").get() as { canonical: string }).canonical).toBe('HydroNet');
    expect((target.prepare("SELECT last_seq FROM publish_watermarks WHERE source_id='source-1'").get() as { last_seq: number }).last_seq).toBe(maxSeq);
    expect((target.prepare("SELECT COUNT(*) AS n FROM search_fts WHERE ref='e1'").get() as { n: number }).n).toBe(1);
    closeDatabase(target);
  });

  it('keeps legacy target rows and makes dry-run read-only', async () => {
    const p = paths();
    const source = openWritableDatabase(p.source);
    source.prepare('DELETE FROM publish_outbox').run();
    source.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('p1','https://example.test','https://example.test/','ok','new','2026-08-04T00:00:00.000Z','h1')").run();
    closeDatabase(source);
    const target = openWritableDatabase(p.target);
    target.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('legacy','https://legacy.test','https://legacy.test/','ok','legacy','2026-08-03T00:00:00.000Z','legacy')").run();
    closeDatabase(target);

    const result = await bootstrapSource({ sourceDbPath: p.source, targetDbPath: p.target, snapshotPath: p.snapshot, sourceId: 'source-1', displayName: 'Underwater', dryRun: true });

    expect(result.status).toBe('dry_run');
    const unchanged = openWritableDatabase(p.target);
    expect((unchanged.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n).toBe(1);
    closeDatabase(unchanged);
    await bootstrapSource({ sourceDbPath: p.source, targetDbPath: p.target, snapshotPath: join(p.dir, 'source-backup-2.sqlite'), sourceId: 'source-1', displayName: 'Underwater' });
    const published = openWritableDatabase(p.target);
    expect((published.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n).toBe(2);
    closeDatabase(published);
  });
});

describe('publication consistency scan', () => {
  it('finds and repairs recent business rows without duplicating existing events', () => {
    const p = paths();
    const db = openWritableDatabase(p.source);
    db.prepare('DELETE FROM publish_outbox').run();
    db.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('p1','https://example.test','https://example.test/','ok','body','2026-08-04T00:00:00.000Z','h1')").run();
    db.prepare('DELETE FROM publish_outbox').run();
    const missing = findMissingPublicationEvents(db, '2026-08-03T23:00:00.000Z');
    expect(missing).toEqual([{ eventType: 'page_bundle', aggregateKey: 'p1' }]);
    expect(repairMissingPublicationEvents(db, missing)).toBe(1);
    expect(findMissingPublicationEvents(db, '2026-08-03T23:00:00.000Z')).toEqual([]);
    closeDatabase(db);
  });
});
