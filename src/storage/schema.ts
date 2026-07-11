import type Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 应用 schema.sql（建表 + PRAGMA）。schema.sql 是表结构的**唯一来源**：
 * SqliteStore.init() 与 classify.ts 都走这里，避免 DDL 散落两处导致漂移。
 */
export function applySchema(db: InstanceType<typeof Database>): void {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  const schema = readFileSync(join(HERE, 'schema.sql'), 'utf8');
  db.exec(schema);
}
