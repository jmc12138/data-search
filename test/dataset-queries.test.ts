import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDatasetSelection } from '../src/dataset/queries.js';

const dirs: string[] = [];

function fixtureDatabase(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dataset-queries-'));
  dirs.push(dir);
  const path = join(dir, 'fixture.db');
  const db = new Database(path);
  db.exec(`
    CREATE TABLE pages (
      url_hash TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      domain TEXT,
      title TEXT,
      text TEXT,
      status TEXT NOT NULL,
      text_len INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE page_labels (
      url_hash TEXT NOT NULL,
      provider TEXT NOT NULL,
      is_asset INTEGER NOT NULL,
      asset_type TEXT,
      is_discovery INTEGER NOT NULL,
      discovery_type TEXT,
      role TEXT,
      entity_name TEXT
    );
  `);
  const body = 'x'.repeat(100);
  db.prepare(
    'INSERT INTO pages VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('agree', 'https://a.example/', 'a.example', 'A', body, 'ok', body.length);
  db.prepare(
    'INSERT INTO pages VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('differ', 'https://b.example/', 'b.example', 'B', body, 'ok', body.length);
  const insert = db.prepare(
    `INSERT INTO page_labels
     (url_hash, provider, is_asset, asset_type, is_discovery, discovery_type, role, entity_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run('agree', 'glm-5.2', 1, 'software', 0, null, 'code_repo', 'Example');
  insert.run('agree', 'deepseek-pro', 1, 'software', 0, null, 'code_repo', ' example ');
  insert.run('differ', 'glm-5.2', 0, null, 1, 'directory', 'directory', null);
  insert.run('differ', 'deepseek-pro', 1, 'software', 0, null, 'code_repo', 'Other');
  db.close();
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('loadDatasetSelection', () => {
  it('loads consensus rows and separately records disagreements', () => {
    const path = fixtureDatabase();
    const initial = new Database(path, { readonly: true });
    const before = initial
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .pluck()
      .all();
    initial.close();

    const selection = loadDatasetSelection(path, 'consensus', 0);

    expect(selection.raw.map((row) => row.url_hash)).toEqual(['agree']);
    expect(selection.raw[0].entity_name).toBe('Example');
    expect(selection.disagreements).toHaveLength(1);
    expect(selection.disagreements[0]).toMatchObject({
      id: 'differ',
      differing_fields: [
        'is_asset',
        'asset_type',
        'is_discovery',
        'discovery_type',
        'role',
        'entity_name',
      ],
    });
    const verify = new Database(path, { readonly: true });
    const after = verify
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .pluck()
      .all();
    verify.close();
    expect(after).toEqual(before);
  });

  it('marks deepseek rows by agreement without excluding either group', () => {
    const selection = loadDatasetSelection(
      fixtureDatabase(),
      'deepseek-with-disagreement',
      0,
    );
    expect(selection.comparisonProvider).toBe(true);
    expect(selection.raw.map((row) => [
      row.url_hash,
      row.is_disagreement,
    ])).toEqual([
      ['agree', 0],
      ['differ', 1],
    ]);
  });
});
