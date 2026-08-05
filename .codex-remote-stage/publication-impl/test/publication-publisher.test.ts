import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase } from '../src/storage/database.js';
import { publishOnce } from '../src/publication/publisher.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openPair(): { sourcePath: string; targetPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-publisher-'));
  tempDirs.push(dir);
  const sourcePath = join(dir, 'source.sqlite');
  const targetPath = join(dir, 'target.sqlite');
  const source = openWritableDatabase(sourcePath);
  const target = openWritableDatabase(targetPath);
  source.prepare('DELETE FROM publish_outbox').run();
  target.prepare('DELETE FROM publish_outbox').run();
  closeDatabase(source);
  closeDatabase(target);
  return { sourcePath, targetPath };
}

describe('publication publisher', () => {
  it('publishes a bounded source batch and advances the watermark atomically', async () => {
    const { sourcePath, targetPath } = openPair();
    const source = openWritableDatabase(sourcePath);
    source.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('p1','https://example.test','https://example.test/','ok','published','2026-08-04T00:00:00.000Z','h1')").run();
    const maxSeq = (source.prepare('SELECT MAX(seq) AS seq FROM publish_outbox').get() as { seq: number }).seq;
    closeDatabase(source);

    const result = await publishOnce({ sourceDbPath: sourcePath, targetDbPath: targetPath, sourceId: 'source-1', displayName: 'Underwater', batchSize: 50 });

    expect(result.status).toBe('done');
    expect(result.toSeq).toBe(maxSeq);
    const target = openWritableDatabase(targetPath);
    expect((target.prepare("SELECT text FROM pages WHERE url_hash='p1'").get() as { text: string }).text).toBe('published');
    expect((target.prepare("SELECT last_seq FROM publish_watermarks WHERE source_id='source-1'").get() as { last_seq: number }).last_seq).toBe(maxSeq);
    expect((target.prepare("SELECT status FROM publish_batches WHERE source_id='source-1'").get() as { status: string }).status).toBe('done');
    expect((target.prepare("SELECT value FROM publication_settings WHERE key='outbox_enabled'").get() as { value: string }).value).toBe('0');
    closeDatabase(target);
  });

  it('is idempotent when the same source is replayed after the watermark', async () => {
    const { sourcePath, targetPath } = openPair();
    const source = openWritableDatabase(sourcePath);
    source.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('p1','https://example.test','https://example.test/','ok','published','2026-08-04T00:00:00.000Z','h1')").run();
    closeDatabase(source);

    const first = await publishOnce({ sourceDbPath: sourcePath, targetDbPath: targetPath, sourceId: 'source-1', displayName: 'Underwater' });
    const second = await publishOnce({ sourceDbPath: sourcePath, targetDbPath: targetPath, sourceId: 'source-1', displayName: 'Underwater' });

    expect(first.status).toBe('done');
    expect(second.status).toBe('empty');
    const target = openWritableDatabase(targetPath);
    expect((target.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n).toBe(1);
    expect((target.prepare('SELECT COUNT(*) AS n FROM publish_batches').get() as { n: number }).n).toBe(1);
    closeDatabase(target);
  });

  it('skips an invalid source page but still commits the watermark', async () => {
    const { sourcePath, targetPath } = openPair();
    const source = openWritableDatabase(sourcePath);
    source.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('p1','https://example.test','https://example.test/','skipped','','2026-08-04T00:00:00.000Z','bad')").run();
    const maxSeq = (source.prepare('SELECT MAX(seq) AS seq FROM publish_outbox').get() as { seq: number }).seq;
    closeDatabase(source);

    const result = await publishOnce({ sourceDbPath: sourcePath, targetDbPath: targetPath, sourceId: 'source-1', displayName: 'Underwater' });

    expect(result.status).toBe('done');
    expect(result.skipped).toBeGreaterThan(0);
    const target = openWritableDatabase(targetPath);
    expect((target.prepare("SELECT last_seq FROM publish_watermarks WHERE source_id='source-1'").get() as { last_seq: number }).last_seq).toBe(maxSeq);
    expect((target.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n).toBe(0);
    closeDatabase(target);
  });

  it('does not publish while another publisher owns the source lock', async () => {
    const { sourcePath, targetPath } = openPair();
    const target = openWritableDatabase(targetPath);
    target.prepare("INSERT INTO runtime_locks(scope,owner_run_id,acquired_at) VALUES ('publisher:source-1','other','2026-08-04T00:00:00.000Z')").run();
    closeDatabase(target);

    const result = await publishOnce({ sourceDbPath: sourcePath, targetDbPath: targetPath, sourceId: 'source-1', displayName: 'Underwater' });

    expect(result.status).toBe('lock_busy');
  });

  it('supports dry-run without changing target business rows or watermarks', async () => {
    const { sourcePath, targetPath } = openPair();
    const source = openWritableDatabase(sourcePath);
    source.prepare("INSERT INTO pages (url_hash,url,normalized_url,status,text,fetched_at,content_hash) VALUES ('p1','https://example.test','https://example.test/','ok','published','2026-08-04T00:00:00.000Z','h1')").run();
    closeDatabase(source);

    const result = await publishOnce({ sourceDbPath: sourcePath, targetDbPath: targetPath, sourceId: 'source-1', displayName: 'Underwater', dryRun: true });

    expect(result.status).toBe('dry_run');
    const target = openWritableDatabase(targetPath);
    expect((target.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n).toBe(0);
    expect((target.prepare('SELECT COUNT(*) AS n FROM publish_watermarks').get() as { n: number }).n).toBe(0);
    closeDatabase(target);
  });
});
