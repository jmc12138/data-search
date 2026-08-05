import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  closeDatabase,
  openReadOnlyDatabase,
  openWritableDatabase,
} from '../src/storage/database.js';
import { DATABASE_MIGRATIONS } from '../src/storage/migrations.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-db-'));
  tempDirs.push(dir);
  return join(dir, 'search.sqlite');
}

describe('database lifecycle', () => {
  it('initializes a new writable database and seeds reference data', () => {
    const path = tempDbPath();
    const db = openWritableDatabase(path);
    expect((db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n)
      .toBe(DATABASE_MIGRATIONS.length);
    expect((db.prepare('SELECT COUNT(*) AS n FROM domains').get() as { n: number }).n).toBeGreaterThan(0);
    closeDatabase(db);
  });

  it('opens an initialized database read-only without changing lifecycle state', () => {
    const path = tempDbPath();
    const writable = openWritableDatabase(path);
    const before = (writable.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n;
    closeDatabase(writable);

    const readonly = openReadOnlyDatabase(path);
    expect(() => readonly.exec('CREATE TABLE forbidden (value TEXT)')).toThrow();
    expect((readonly.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n).toBe(before);
    closeDatabase(readonly);
  });

  it('rejects missing and uninitialized databases on read-only open', () => {
    const missing = tempDbPath();
    expect(() => openReadOnlyDatabase(missing)).toThrowError(expect.objectContaining({ code: 'DATABASE_NOT_FOUND' }));

    const uninitialized = tempDbPath();
    const empty = new Database(uninitialized);
    empty.close();
    expect(() => openReadOnlyDatabase(uninitialized)).toThrowError(
      expect.objectContaining({ code: 'DATABASE_NOT_INITIALIZED' }),
    );
  });

  it('upgrades a legacy entities table without losing business data', () => {
    const path = tempDbPath();
    const db = new Database(path);
    db.exec('CREATE TABLE entities (entity_id TEXT PRIMARY KEY, canonical TEXT, kind TEXT, aliases TEXT, description TEXT, updated_at TEXT)');
    db.prepare("INSERT INTO entities (entity_id, canonical, kind) VALUES ('e1', 'KiwiSDR', 'software')").run();
    db.close();

    const upgraded = openWritableDatabase(path);
    const row = upgraded.prepare("SELECT canonical, purpose FROM entities WHERE entity_id='e1'").get() as {
      canonical: string;
      purpose: string | null;
    };
    expect(row).toEqual({ canonical: 'KiwiSDR', purpose: null });
    expect((upgraded.pragma('table_info(entities)') as Array<{ name: string }>).map((column) => column.name)).toContain('purpose');
    closeDatabase(upgraded);
  });

  it('reports a pending migration before allowing read-only queries', () => {
    const path = tempDbPath();
    const db = openWritableDatabase(path);
    db.prepare('DELETE FROM schema_migrations WHERE version = 4').run();
    closeDatabase(db);
    expect(() => openReadOnlyDatabase(path)).toThrowError(
      expect.objectContaining({ code: 'DATABASE_MIGRATION_REQUIRED' }),
    );
  });
});
