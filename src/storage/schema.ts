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
  db.pragma('busy_timeout = 5000');
  migrateLegacyLabels(db);
  const schema = readFileSync(join(HERE, 'schema.sql'), 'utf8');
  db.exec(schema);
}

function tableColumns(db: InstanceType<typeof Database>, table: string): Set<string> {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function migrateTable(
  db: InstanceType<typeof Database>,
  table: 'page_labels' | 'domain_labels',
  requiredColumn: string,
): void {
  const columns = tableColumns(db, table);
  if (columns.size === 0 || columns.has(requiredColumn)) return;
  const backup = `${table}_legacy_5facet_${Date.now()}`;
  db.exec(`ALTER TABLE ${table} RENAME TO ${backup}`);
}

function migrateLegacyLabels(db: InstanceType<typeof Database>): void {
  migrateTable(db, 'page_labels', 'is_asset');
  migrateTable(db, 'domain_labels', 'is_asset');
}
