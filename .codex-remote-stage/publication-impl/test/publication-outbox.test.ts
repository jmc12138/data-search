import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase, type SqliteDatabase } from '../src/storage/database.js';
import { enqueuePublishEvent } from '../src/publication/outbox.js';
import { SqliteStore } from '../src/storage/sqlite-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openTestDatabase(): SqliteDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-outbox-'));
  tempDirs.push(dir);
  const db = openWritableDatabase(join(dir, 'source.sqlite'));
  db.prepare('DELETE FROM publish_outbox').run();
  return db;
}

function events(db: SqliteDatabase): Array<{ seq: number; run_id: string | null; event_type: string; aggregate_key: string }> {
  return db.prepare('SELECT seq, run_id, event_type, aggregate_key FROM publish_outbox ORDER BY seq').all() as Array<{
    seq: number;
    run_id: string | null;
    event_type: string;
    aggregate_key: string;
  }>;
}

describe('publication outbox', () => {
  it('emits page bundle events for page-owned business changes', () => {
    const db = openTestDatabase();
    db.prepare("INSERT INTO pipeline_runs (started_at, run_id, status) VALUES ('2026-08-04T00:00:00.000Z', 'run-1', 'running')").run();
    db.prepare('DELETE FROM publish_outbox').run();

    db.prepare("INSERT INTO pages (url_hash, url, normalized_url, status, text, fetched_at) VALUES ('p1', 'https://example.test', 'https://example.test/', 'ok', 'body', '2026-08-04T00:00:01.000Z')").run();
    db.prepare("UPDATE pages SET title='new title' WHERE url_hash='p1'").run();
    db.prepare("INSERT INTO page_labels (url_hash, provider, is_asset, is_discovery) VALUES ('p1', 'qwen4b', 1, 0)").run();
    db.prepare("INSERT INTO page_extractions (url_hash, summary, extracted_at) VALUES ('p1', 'summary', '2026-08-04T00:00:02.000Z')").run();
    db.prepare("INSERT INTO page_entities (url_hash, entity_id, kind) VALUES ('p1', 'entity-1', 'software')").run();
    db.prepare("INSERT INTO aggregators (url_hash, url, updated_at) VALUES ('p1', 'https://example.test', '2026-08-04T00:00:03.000Z')").run();

    expect(events(db)).toHaveLength(6);
    expect(events(db).every((event) => event.event_type === 'page_bundle' && event.aggregate_key === 'p1')).toBe(true);
    expect(events(db).every((event) => event.run_id === 'run-1')).toBe(true);
    closeDatabase(db);
  });

  it('emits entity bundle events for entity-owned business changes', () => {
    const db = openTestDatabase();
    db.prepare("INSERT INTO entities (entity_id, canonical, kind, canonical_norm, updated_at) VALUES ('entity-1', 'HydroNet', 'software', 'hydronet', '2026-08-04T00:00:00.000Z')").run();
    db.prepare("INSERT INTO entity_aliases (alias_norm, entity_id) VALUES ('hydro-net', 'entity-1')").run();
    db.prepare("INSERT INTO asset_instances (instance_id, entity_id, host, port, updated_at) VALUES ('instance-1', 'entity-1', 'host.test', 443, '2026-08-04T00:00:01.000Z')").run();
    db.prepare("INSERT INTO entity_domains (entity_id, domain_id, source) VALUES ('entity-1', 'underwater_acoustic', 'extract')").run();
    db.prepare("INSERT INTO github_repos (entity_id, canonical, status, fetched_at) VALUES ('entity-1', 'HydroNet', 'ok', '2026-08-04T00:00:02.000Z')").run();
    db.prepare("INSERT INTO protocol_summaries (entity_id, canonical, status, fetched_at) VALUES ('entity-1', 'HydroNet', 'ok', '2026-08-04T00:00:03.000Z')").run();
    db.prepare("INSERT INTO entity_domain_summaries (entity_id, domain_id, canonical, status, fetched_at) VALUES ('entity-1', 'underwater_acoustic', 'HydroNet', 'ok', '2026-08-04T00:00:04.000Z')").run();

    expect(events(db)).toHaveLength(7);
    expect(events(db).every((event) => event.event_type === 'entity_bundle' && event.aggregate_key === 'entity-1')).toBe(true);
    closeDatabase(db);
  });

  it('emits reference data events for taxonomy and domain labels', () => {
    const db = openTestDatabase();
    db.prepare("INSERT INTO domains (domain_id, name_zh) VALUES ('test_domain', '测试领域')").run();
    db.prepare("INSERT INTO categories (kind, domain_id, category_slug, name_zh) VALUES ('software', 'test_domain', 'test_category', '测试分类')").run();
    db.prepare("INSERT INTO domain_labels (domain, provider, updated_at) VALUES ('example.test', 'qwen4b', '2026-08-04T00:00:00.000Z')").run();

    expect(events(db).map((event) => [event.event_type, event.aggregate_key])).toEqual([
      ['reference_data', 'test_domain'],
      ['reference_data', 'software:test_domain'],
      ['reference_data', 'example.test'],
    ]);
    closeDatabase(db);
  });

  it('adds one aggregate event for a complete link replacement transaction', () => {
    const db = openTestDatabase();
    const store = new SqliteStore(db);

    store.insertLinks('p1', [
      { url: 'https://one.test', anchor: 'one' },
      { url: 'https://two.test', anchor: 'two' },
    ]);

    expect((db.prepare("SELECT COUNT(*) AS n FROM links WHERE from_url_hash='p1'").get() as { n: number }).n).toBe(2);
    expect(events(db).map((event) => [event.event_type, event.aggregate_key])).toEqual([['page_bundle', 'p1']]);
    closeDatabase(db);
  });

  it('emits append-only run snapshots and preserves duplicate aggregate events', () => {
    const db = openTestDatabase();
    db.prepare("INSERT INTO pipeline_runs (started_at, run_id, status) VALUES ('2026-08-04T00:00:00.000Z', 'run-1', 'running')").run();
    db.prepare("UPDATE pipeline_runs SET status='done', finished_at='2026-08-04T00:01:00.000Z' WHERE run_id='run-1'").run();
    enqueuePublishEvent(db, 'page_bundle', 'p1', 'run-1', '2026-08-04T00:01:01.000Z');
    enqueuePublishEvent(db, 'page_bundle', 'p1', 'run-1', '2026-08-04T00:01:02.000Z');

    const rows = events(db);
    expect(rows.map((event) => event.event_type)).toEqual(['run_snapshot', 'run_snapshot', 'page_bundle', 'page_bundle']);
    expect(rows.map((event) => event.seq)).toEqual([...rows.map((event) => event.seq)].sort((left, right) => left - right));
    closeDatabase(db);
  });

  it('does not emit events when outbox is disabled for a target database', () => {
    const db = openTestDatabase();
    db.prepare("UPDATE publication_settings SET value='0' WHERE key='outbox_enabled'").run();
    db.prepare("INSERT INTO pages (url_hash, url, normalized_url, status, text, fetched_at) VALUES ('p1', 'https://example.test', 'https://example.test/', 'ok', 'body', '2026-08-04T00:00:00.000Z')").run();
    enqueuePublishEvent(db, 'page_bundle', 'p1');

    expect(events(db)).toEqual([]);
    closeDatabase(db);
  });
});
