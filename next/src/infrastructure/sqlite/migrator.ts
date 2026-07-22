import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppError } from '../../domain/errors.js';
import type { SqliteConnection } from './connection.js';

export interface MigrationSource {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export interface MigrationReport {
  readonly appliedVersions: readonly number[];
  readonly currentVersion: number;
}

interface AppliedMigrationRow {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

const CREATE_MIGRATION_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )
`;

function migrationError(code: string, message: string, cause?: unknown): never {
  throw new AppError({ code, message, retryable: false, cause });
}

function migrationChecksum(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

function migrationTableExists(database: SqliteConnection): boolean {
  const row = database
    .prepare<[], { count: number }>(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();
  return row?.count === 1;
}

function validateMigrations(migrations: readonly MigrationSource[]): readonly MigrationSource[] {
  const sorted = [...migrations].sort((left, right) => left.version - right.version);
  const versions = new Set<number>();
  for (const migration of sorted) {
    if (!Number.isSafeInteger(migration.version) || migration.version < 1) {
      migrationError('MIGRATION_DEFINITION_INVALID', 'migration version 必须是正安全整数');
    }
    if (!migration.name.trim() || !migration.sql.trim()) {
      migrationError(
        'MIGRATION_DEFINITION_INVALID',
        `migration ${migration.version} 的 name 和 sql 不能为空`,
      );
    }
    if (versions.has(migration.version)) {
      migrationError('MIGRATION_VERSION_CONFLICT', `migration version 重复: ${migration.version}`);
    }
    versions.add(migration.version);
  }
  return sorted;
}

export function loadCoreMigrations(): readonly MigrationSource[] {
  const coreSql = readFileSync(new URL('./migrations/0001_core.sql', import.meta.url), 'utf8');
  const workInvariantsSql = readFileSync(
    new URL('./migrations/0002_work_invariants.sql', import.meta.url),
    'utf8',
  );
  return Object.freeze([
    Object.freeze({ version: 1, name: 'core', sql: coreSql }),
    Object.freeze({ version: 2, name: 'work-invariants', sql: workInvariantsSql }),
  ]);
}

export function migrateDatabase(
  database: SqliteConnection,
  migrations: readonly MigrationSource[] = loadCoreMigrations(),
): MigrationReport {
  const sources = validateMigrations(migrations);
  if (!migrationTableExists(database)) {
    if (database.readonly) {
      migrationError('MIGRATION_READ_ONLY', 'read-only 数据库缺少 schema_migrations');
    }
    database.transaction(() => database.exec(CREATE_MIGRATION_TABLE)).immediate();
  }

  const appliedRows = database
    .prepare<[], AppliedMigrationRow>(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
    )
    .all();
  const sourcesByVersion = new Map(sources.map((source) => [source.version, source]));
  const appliedVersions = new Set<number>();

  for (const applied of appliedRows) {
    const source = sourcesByVersion.get(applied.version);
    if (!source) {
      migrationError(
        'MIGRATION_DATABASE_NEWER',
        `数据库包含当前程序未知的 migration: ${applied.version}`,
      );
    }
    if (applied.name !== source.name) {
      migrationError(
        'MIGRATION_METADATA_MISMATCH',
        `migration ${applied.version} 名称不一致`,
      );
    }
    if (applied.checksum !== migrationChecksum(source.sql)) {
      migrationError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `migration ${applied.version} checksum 不一致`,
      );
    }
    appliedVersions.add(applied.version);
  }

  const pending = sources.filter((source) => !appliedVersions.has(source.version));
  if (pending.length > 0 && database.readonly) {
    migrationError('MIGRATION_READ_ONLY', 'read-only 数据库存在未应用 migration');
  }

  const newlyApplied: number[] = [];
  const insertMigration = database.prepare<[number, string, string, string]>(
    'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
  );
  for (const source of pending) {
    const apply = database.transaction(() => {
      database.exec(source.sql);
      insertMigration.run(
        source.version,
        source.name,
        migrationChecksum(source.sql),
        new Date().toISOString(),
      );
    });
    try {
      apply.immediate();
      newlyApplied.push(source.version);
    } catch (cause) {
      migrationError(
        'MIGRATION_APPLY_FAILED',
        `migration ${source.version} (${source.name}) 执行失败`,
        cause,
      );
    }
  }

  const currentVersion = sources.length === 0 ? 0 : sources[sources.length - 1]?.version ?? 0;
  return Object.freeze({
    appliedVersions: Object.freeze(newlyApplied),
    currentVersion,
  });
}
