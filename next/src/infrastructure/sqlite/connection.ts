import Database from 'better-sqlite3';
import { AppError } from '../../domain/errors.js';

export type SqliteConnection = Database.Database;

export interface SqliteConnectionOptions {
  readonly filename: string;
  readonly mode: 'read-write' | 'read-only';
  readonly busyTimeoutMs?: number;
}

export function openSqliteConnection(options: SqliteConnectionOptions): SqliteConnection {
  if (!options.filename.trim()) {
    throw new AppError({
      code: 'SQLITE_PATH_INVALID',
      message: 'SQLite filename 不能为空',
      retryable: false,
    });
  }
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new AppError({
      code: 'SQLITE_TIMEOUT_INVALID',
      message: 'busyTimeoutMs 必须是非负安全整数',
      retryable: false,
    });
  }

  let database: SqliteConnection | undefined;
  try {
    database = new Database(options.filename, {
      readonly: options.mode === 'read-only',
      fileMustExist: options.mode === 'read-only',
      timeout: busyTimeoutMs,
    });
    database.pragma(`busy_timeout = ${busyTimeoutMs}`);
    database.pragma('foreign_keys = ON');
    if (options.mode === 'read-write') {
      database.pragma('journal_mode = WAL');
      database.pragma('synchronous = NORMAL');
    } else {
      database.pragma('query_only = ON');
    }
    return database;
  } catch (cause) {
    if (database?.open) database.close();
    throw new AppError({
      code: 'SQLITE_OPEN_FAILED',
      message: `无法打开 B SQLite 数据库: ${options.filename}`,
      retryable: false,
      cause,
    });
  }
}
