import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase } from '../src/storage/database.js';
import { DATABASE_MIGRATIONS } from '../src/storage/migrations.js';
import { migrateDatabase } from '../src/storage/migration-runner.js';

const tempDirs: string[] = [];
const publicationTables = [
  'publication_settings',
  'publish_outbox',
  'publish_sources',
  'publish_watermarks',
  'publish_batches',
  'published_run_snapshots',
  'publish_record_map',
  'publish_entity_map',
  'published_record_history',
  'publish_conflicts',
] as const;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-schema-'));
  tempDirs.push(dir);
  return join(dir, 'search.sqlite');
}

function tableNames(db: ReturnType<typeof openWritableDatabase>): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>)
    .map((row) => row.name);
}

describe('publication schema', () => {
  it('initializes the publication ledger and required indexes', () => {
    const db = openWritableDatabase(tempDbPath());

    expect(tableNames(db)).toEqual(expect.arrayContaining(publicationTables));
    expect((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_publish_outbox_seq'").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_publish_batches_source_started'").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_publish_conflicts_source_created'").get() as { n: number }).n).toBe(1);

    const first = db.prepare("INSERT INTO publish_outbox (event_type, aggregate_key, created_at) VALUES ('page_bundle', 'p1', '2026-08-04T00:00:00.000Z')").run();
    const second = db.prepare("INSERT INTO publish_outbox (event_type, aggregate_key, created_at) VALUES ('page_bundle', 'p1', '2026-08-04T00:00:01.000Z')").run();
    expect(Number(second.lastInsertRowid)).toBe(Number(first.lastInsertRowid) + 1);
    closeDatabase(db);
  });

  it('repairs a database missing the latest publication migration without touching business rows', () => {
    const path = tempDbPath();
    const initial = openWritableDatabase(path);
    initial.prepare("INSERT INTO pages (url_hash, url, normalized_url, status, fetched_at) VALUES ('keep', 'https://example.test', 'https://example.test/', 'ok', '2026-08-04T00:00:00.000Z')").run();
    initial.pragma('foreign_keys = OFF');
    for (const table of publicationTables.slice().reverse()) initial.exec(`DROP TABLE IF EXISTS ${table}`);
    const publicationVersion = DATABASE_MIGRATIONS.find((migration) => migration.name === 'add-publication-ledger')?.version;
    expect(publicationVersion).toBeTypeOf('number');
    initial.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(publicationVersion);
    closeDatabase(initial);

    const upgraded = openWritableDatabase(path);
    expect(tableNames(upgraded)).toEqual(expect.arrayContaining(publicationTables));
    expect((upgraded.prepare("SELECT COUNT(*) AS n FROM pages WHERE url_hash='keep'").get() as { n: number }).n).toBe(1);
    closeDatabase(upgraded);
  });

  it('keeps publication migration compatible with a minimal legacy database', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE pipeline_runs (started_at TEXT NOT NULL);
    `);
    for (const migration of DATABASE_MIGRATIONS.slice(0, 11)) {
      db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)')
        .run(migration.version, migration.name, '2026-08-04T00:00:00.000Z');
    }

    expect(() => migrateDatabase(db, DATABASE_MIGRATIONS)).not.toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='publish_outbox'").get()).toEqual({ name: 'publish_outbox' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='trg_publish_pages_insert'").get()).toBeUndefined();
    db.close();
  });

  it('creates outbox triggers for source tables present in a partial legacy database', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE pipeline_runs (run_id TEXT, status TEXT, started_at TEXT NOT NULL);
      CREATE TABLE pages (
        url_hash TEXT PRIMARY KEY, title TEXT, text TEXT, status TEXT, skip_reason TEXT,
        http_status INTEGER, content_type TEXT, final_url TEXT, fetched_at TEXT, content_hash TEXT
      );
    `);
    for (const migration of DATABASE_MIGRATIONS.slice(0, 11)) {
      db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)')
        .run(migration.version, migration.name, '2026-08-04T00:00:00.000Z');
    }

    migrateDatabase(db, DATABASE_MIGRATIONS);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='trg_publish_pages_insert'").get()).toEqual({ name: 'trg_publish_pages_insert' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='trg_publish_entities_insert'").get()).toBeUndefined();
    db.close();
  });
});
