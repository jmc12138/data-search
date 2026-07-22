import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export interface DatabaseManifest {
  version: 1;
  sqliteVersion: string;
  schemaSha256: string;
  tables: Array<{ name: string; rowCount: number; contentSha256: string }>;
  databaseSha256: string;
}

interface SchemaRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string;
}

interface ColumnInfo {
  cid: number;
  name: string;
  pk: number;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function stableValue(value: unknown): string {
  if (value === null) return 'n:0:';
  if (typeof value === 'bigint') {
    const encoded = value.toString(10);
    return `i:${Buffer.byteLength(encoded)}:${encoded}`;
  }
  if (typeof value === 'number') {
    const encoded = Number.isNaN(value)
      ? 'NaN'
      : value === Infinity
        ? 'Infinity'
        : value === -Infinity
          ? '-Infinity'
          : Object.is(value, -0)
            ? '-0'
            : value.toString();
    return `r:${Buffer.byteLength(encoded)}:${encoded}`;
  }
  if (typeof value === 'string') return `t:${Buffer.byteLength(value, 'utf8')}:${value}`;
  if (Buffer.isBuffer(value)) {
    const encoded = value.toString('base64');
    return `b:${Buffer.byteLength(encoded)}:${encoded}`;
  }
  throw new Error(`不支持的 SQLite 值类型: ${typeof value}`);
}

function tableManifest(
  database: InstanceType<typeof Database>,
  tableName: string,
): { name: string; rowCount: number; contentSha256: string } {
  const quotedTable = quoteIdentifier(tableName);
  const columns = (
    database.prepare(`PRAGMA table_info(${quotedTable})`).all() as Array<{
      cid: number | bigint;
      name: string;
      pk: number | bigint;
    }>
  ).map((column) => ({ cid: Number(column.cid), name: column.name, pk: Number(column.pk) }));
  if (columns.length === 0) throw new Error(`无法读取表结构: ${tableName}`);

  const primaryKey = columns
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk);
  const orderColumns = primaryKey.length > 0 ? primaryKey : [...columns].sort((a, b) => a.cid - b.cid);
  const orderBy = orderColumns.map((column) => quoteIdentifier(column.name)).join(', ');
  const statement = database.prepare(`SELECT * FROM ${quotedTable} ORDER BY ${orderBy}`);
  const contentHash = createHash('sha256');
  let rowCount = 0;

  for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
    contentHash.update('row\0', 'utf8');
    for (const column of [...columns].sort((a, b) => a.cid - b.cid)) {
      contentHash.update(stableValue(row[column.name]), 'utf8');
      contentHash.update('\0', 'utf8');
    }
    rowCount++;
  }

  return { name: tableName, rowCount, contentSha256: contentHash.digest('hex') };
}

export function buildDatabaseManifest(databasePath: string): DatabaseManifest {
  if (/(?:-wal|-shm)$/i.test(databasePath)) {
    throw new Error(`拒绝 SQLite 辅助文件路径（-wal/-shm）: ${databasePath}`);
  }

  const database = new Database(resolve(databasePath), { readonly: true, fileMustExist: true });
  database.defaultSafeIntegers(true);
  try {
    const schemaRows = database
      .prepare(
        `SELECT type, name, tbl_name, sql
         FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
         ORDER BY type, name`,
      )
      .all() as SchemaRow[];
    const schemaText = schemaRows
      .map((row) => [row.type, row.name, row.tbl_name, normalizeSql(row.sql)].join('\0'))
      .join('\n');
    const schemaSha256 = sha256(schemaText);
    const tables = schemaRows
      .filter((row) => row.type === 'table')
      .map((row) => tableManifest(database, row.name));
    const sqliteVersion = String(
      (database.prepare('SELECT sqlite_version() AS version').get() as { version: string }).version,
    );
    const withoutDatabaseHash = { version: 1 as const, sqliteVersion, schemaSha256, tables };
    return {
      ...withoutDatabaseHash,
      databaseSha256: sha256(JSON.stringify(withoutDatabaseHash)),
    };
  } finally {
    database.close();
  }
}

interface ManifestArgs {
  db: string;
  out: string;
}

function parseManifestArgs(argv: string[]): ManifestArgs {
  let db = '';
  let out = '';
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--db') db = argv[++index] ?? '';
    else if (argument === '--out') out = argv[++index] ?? '';
    else throw new Error(`未知参数: ${argument}`);
  }
  if (!db.trim()) throw new Error('缺少 --db <path>');
  if (!out.trim()) throw new Error('缺少 --out <path>');
  if (existsSync(out)) throw new Error(`目标文件已存在: ${out}`);
  return { db: db.trim(), out: out.trim() };
}

function main(): void {
  const args = parseManifestArgs(process.argv.slice(2));
  const manifest = buildDatabaseManifest(args.db);
  mkdirSync(dirname(resolve(args.out)), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  console.log(`SQLite manifest 完成: ${args.out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
