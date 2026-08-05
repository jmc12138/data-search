import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  inspectMigrationState,
  migrateDatabase,
  type Migration,
} from '../src/storage/migration-runner.js';
import { DatabaseLifecycleError } from '../src/storage/database-errors.js';

type DB = InstanceType<typeof Database>;

function migrations(log: string[]): Migration<DB>[] {
  return [
    { version: 1, name: 'one', up: (db) => { db.exec('CREATE TABLE first (value TEXT)'); log.push('one'); } },
    { version: 2, name: 'two', up: (db) => { db.exec('CREATE TABLE second (value TEXT)'); log.push('two'); } },
  ];
}

describe('migration runner', () => {
  it('applies ordered migrations once and records markers', () => {
    const db = new Database(':memory:');
    const log: string[] = [];

    expect(migrateDatabase(db, migrations(log))).toEqual({ currentVersion: 2, pendingVersions: [] });
    expect(migrateDatabase(db, migrations(log))).toEqual({ currentVersion: 2, pendingVersions: [] });
    expect(log).toEqual(['one', 'two']);
    expect(db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all()).toEqual([
      { version: 1, name: 'one' },
      { version: 2, name: 'two' },
    ]);
    db.close();
  });

  it('rolls back a failed migration and its marker', () => {
    const db = new Database(':memory:');
    const broken: Migration<DB>[] = [
      { version: 1, name: 'one', up: (connection) => connection.exec('CREATE TABLE first (value TEXT)') },
      { version: 2, name: 'broken', up: (connection) => {
        connection.exec('CREATE TABLE transient (value TEXT)');
        throw new Error('boom');
      } },
    ];

    expect(() => migrateDatabase(db, broken)).toThrowError(
      expect.objectContaining({ code: 'DATABASE_MIGRATION_FAILED' }),
    );
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='transient'").get()).toBeUndefined();
    expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 1 }]);
    db.close();
  });

  it('rejects duplicate versions and names before changing the database', () => {
    const db = new Database(':memory:');
    expect(() => migrateDatabase(db, [
      { version: 1, name: 'same', up: () => undefined },
      { version: 1, name: 'other', up: () => undefined },
    ])).toThrow(DatabaseLifecycleError);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()).toBeUndefined();
    db.close();
  });

  it('reports pending migrations without writing when inspecting state', () => {
    const db = new Database(':memory:');
    const available = migrations([]);
    expect(inspectMigrationState(db, available)).toEqual({ currentVersion: 0, pendingVersions: [1, 2] });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()).toBeUndefined();
    db.close();
  });

  it('rejects a database whose marker is ahead of available migrations', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TEXT NOT NULL)');
    db.prepare('INSERT INTO schema_migrations VALUES (9, ?, ?)').run('future', new Date().toISOString());
    expect(() => migrateDatabase(db, migrations([]))).toThrowError(
      expect.objectContaining({ code: 'DATABASE_VERSION_AHEAD' }),
    );
    db.close();
  });
});
