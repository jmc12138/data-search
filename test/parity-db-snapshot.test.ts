import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDatabase } from '../tools/parity/backup-db.js';
import { buildDatabaseManifest } from '../tools/parity/db-manifest.js';

const tempDirectories: string[] = [];

function makeTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-parity-db-'));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('SQLite baseline snapshot', () => {
  it('在 WAL 活动时生成一致且只读的副本', async () => {
    const directory = makeTempDirectory();
    const source = join(directory, 'source.db');
    const copy = join(directory, 'copy.db');
    const writer = new Database(source);
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    writer.prepare('INSERT INTO items(value) VALUES (?)').run('before');

    await backupDatabase(source, copy);
    writer.prepare('INSERT INTO items(value) VALUES (?)').run('after');

    const snapshot = new Database(copy, { readonly: true });
    expect(snapshot.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(snapshot.prepare('SELECT value FROM items ORDER BY id').all()).toEqual([
      { value: 'before' },
    ]);
    expect(writer.prepare('SELECT value FROM items ORDER BY id').all()).toEqual([
      { value: 'before' },
      { value: 'after' },
    ]);
    snapshot.close();
    writer.close();
  });

  it('拒绝同路径和覆盖已有目标', async () => {
    const directory = makeTempDirectory();
    const source = join(directory, 'source.db');
    const copy = join(directory, 'copy.db');
    new Database(source).close();
    new Database(copy).close();

    await expect(backupDatabase(source, source)).rejects.toThrow('不能相同');
    await expect(backupDatabase(source, copy)).rejects.toThrow('目标文件已存在');
  });

  it('生成可重复且对单表变化敏感的确定性 manifest', () => {
    const directory = makeTempDirectory();
    const databasePath = join(directory, 'snapshot.db');
    const writer = new Database(databasePath);
    writer.exec(`
      CREATE TABLE items(
        id INTEGER PRIMARY KEY,
        value TEXT,
        score REAL,
        payload BLOB
      );
      CREATE TABLE pairs(left_value TEXT, right_value INTEGER);
    `);
    writer.prepare('INSERT INTO items(value, score, payload) VALUES (?, ?, ?)').run(
      'alpha',
      1.5,
      Buffer.from([0, 1, 255]),
    );
    writer.prepare('INSERT INTO pairs(left_value, right_value) VALUES (?, ?)').run('z', 2);
    writer.prepare('INSERT INTO pairs(left_value, right_value) VALUES (?, ?)').run('a', 1);
    writer.close();

    const first = buildDatabaseManifest(databasePath);
    const second = buildDatabaseManifest(databasePath);
    expect(second).toEqual(first);
    expect(first.tables.map((table) => [table.name, table.rowCount])).toEqual([
      ['items', 1],
      ['pairs', 2],
    ]);

    const updater = new Database(databasePath);
    updater.prepare('UPDATE items SET value = ? WHERE id = 1').run('beta');
    updater.close();
    const changed = buildDatabaseManifest(databasePath);
    const firstTables = Object.fromEntries(first.tables.map((table) => [table.name, table]));
    const changedTables = Object.fromEntries(changed.tables.map((table) => [table.name, table]));

    expect(changed.schemaSha256).toBe(first.schemaSha256);
    expect(changedTables.items.contentSha256).not.toBe(firstTables.items.contentSha256);
    expect(changedTables.pairs.contentSha256).toBe(firstTables.pairs.contentSha256);
    expect(changed.databaseSha256).not.toBe(first.databaseSha256);
  });

  it('拒绝 SQLite 辅助文件路径', () => {
    expect(() => buildDatabaseManifest('snapshot.db-wal')).toThrow('-wal');
    expect(() => buildDatabaseManifest('snapshot.db-shm')).toThrow('-shm');
  });
});
