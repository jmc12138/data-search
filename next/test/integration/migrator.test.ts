import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { openSqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import {
  loadCoreMigrations,
  migrateDatabase,
  type MigrationSource,
} from '../../src/infrastructure/sqlite/migrator.js';

const temporaryDirectories: string[] = [];

function temporaryDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-migrator-'));
  temporaryDirectories.push(directory);
  return join(directory, 'next.db');
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function expectAppError(action: () => unknown, code: string): AppError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code, retryable: false });
    return error as AppError;
  }
  throw new Error(`预期抛出 ${code}`);
}

describe('SQLite versioned migrator', () => {
  it('记录版本、名称和 checksum，重复运行不产生变化', () => {
    const database = openSqliteConnection({ filename: temporaryDatabasePath(), mode: 'read-write' });
    try {
      const first = migrateDatabase(database);
      const migrationRows = database
        .prepare<[], { version: number; name: string; checksum: string }>(
          'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
        )
        .all();
      const tables = database
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all()
        .map((row) => row.name);
      const second = migrateDatabase(database);

      expect(first).toEqual({ appliedVersions: [1, 2], currentVersion: 2 });
      expect(second).toEqual({ appliedVersions: [], currentVersion: 2 });
      expect(migrationRows).toHaveLength(2);
      expect(migrationRows[0]).toMatchObject({ version: 1, name: 'core' });
      expect(migrationRows[0]?.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(tables).toEqual(
        expect.arrayContaining([
          'pipeline_runs',
          'work_items',
          'work_attempts',
          'usage_events',
          'resources',
          'artifacts',
          'documents',
          'relation_assertions',
          'relation_projection',
        ]),
      );
    } finally {
      database.close();
    }
  });

  it('已应用版本 checksum 被修改时拒绝启动', () => {
    const database = openSqliteConnection({ filename: temporaryDatabasePath(), mode: 'read-write' });
    try {
      migrateDatabase(database);
      database.prepare("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1").run();

      expectAppError(() => migrateDatabase(database), 'MIGRATION_CHECKSUM_MISMATCH');
    } finally {
      database.close();
    }
  });

  it('迁移中任一语句失败时回滚该版本的 DDL 和版本记录', () => {
    const database = openSqliteConnection({ filename: temporaryDatabasePath(), mode: 'read-write' });
    try {
      const failingMigration: MigrationSource = {
        version: 3,
        name: 'failing',
        sql: 'CREATE TABLE should_rollback (id INTEGER); INSERT INTO missing_table VALUES (1);',
      };

      expectAppError(
        () => migrateDatabase(database, [...loadCoreMigrations(), failingMigration]),
        'MIGRATION_APPLY_FAILED',
      );
      const table = database
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'should_rollback'",
        )
        .get();
      const version = database
        .prepare<[], { count: number }>(
          'SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 3',
        )
        .get();

      expect(table?.count).toBe(0);
      expect(version?.count).toBe(0);
    } finally {
      database.close();
    }
  });

  it('read-only 连接不创建迁移表且 SQLite 拒绝 DDL', () => {
    const filename = temporaryDatabasePath();
    const writable = openSqliteConnection({ filename, mode: 'read-write' });
    writable.close();
    const readonly = openSqliteConnection({ filename, mode: 'read-only' });
    try {
      expectAppError(() => migrateDatabase(readonly), 'MIGRATION_READ_ONLY');
      expect(() => readonly.exec('CREATE TABLE forbidden (id INTEGER)')).toThrow();
      const tables = readonly
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'",
        )
        .get();
      expect(tables?.count).toBe(0);
    } finally {
      readonly.close();
    }
  });

  it('已迁移数据库可由 read-only 连接校验且不重复执行 DDL', () => {
    const filename = temporaryDatabasePath();
    const writable = openSqliteConnection({ filename, mode: 'read-write' });
    migrateDatabase(writable);
    writable.close();

    const readonly = openSqliteConnection({ filename, mode: 'read-only' });
    try {
      expect(migrateDatabase(readonly)).toEqual({ appliedVersions: [], currentVersion: 2 });
    } finally {
      readonly.close();
    }
  });
});
