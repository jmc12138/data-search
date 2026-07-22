import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import {
  compareLegacySnapshotToNext,
  migrateLegacyDatabase,
} from '../../src/infrastructure/sqlite/legacy-migrator.js';

const temporaryDirectories: string[] = [];
const openDatabases: Array<InstanceType<typeof Database>> = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    if (database.open) database.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-legacy-migration-'));
  temporaryDirectories.push(directory);
  return directory;
}

function createLegacyFixture(filename: string): InstanceType<typeof Database> {
  const database = new Database(filename);
  openDatabases.push(database);
  database.pragma('journal_mode = WAL');
  database.exec(`
    CREATE TABLE pages (
      url_hash TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      normalized_url TEXT NOT NULL,
      domain TEXT,
      final_url TEXT,
      status TEXT NOT NULL,
      skip_reason TEXT,
      http_status INTEGER,
      content_type TEXT,
      raw_html_path TEXT,
      title TEXT,
      text TEXT,
      fetched_at TEXT NOT NULL,
      content_hash TEXT,
      fetch_count INTEGER
    );
    CREATE TABLE links (
      from_url_hash TEXT NOT NULL,
      to_url TEXT NOT NULL,
      anchor TEXT,
      rel TEXT,
      weight REAL,
      PRIMARY KEY (from_url_hash, to_url)
    );
    CREATE TABLE page_labels (
      url_hash TEXT NOT NULL,
      provider TEXT NOT NULL,
      is_asset INTEGER NOT NULL,
      asset_type TEXT,
      is_discovery INTEGER NOT NULL,
      discovery_type TEXT,
      role TEXT,
      entity_name TEXT,
      confidence REAL,
      evidence TEXT,
      model TEXT,
      labeled_at TEXT,
      raw_json TEXT,
      PRIMARY KEY (url_hash, provider)
    );
    CREATE TABLE entities (
      entity_id TEXT PRIMARY KEY,
      canonical TEXT NOT NULL,
      kind TEXT NOT NULL,
      layer TEXT,
      category TEXT,
      aliases TEXT,
      description TEXT,
      purpose TEXT,
      homepage TEXT,
      vendor_or_org TEXT,
      repo_url TEXT,
      license TEXT,
      lang TEXT,
      first_seen_page TEXT,
      updated_at TEXT
    );
    CREATE TABLE entity_aliases (
      alias_norm TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL
    );
    CREATE TABLE asset_instances (
      instance_id TEXT PRIMARY KEY,
      entity_id TEXT,
      software TEXT,
      url TEXT,
      host TEXT,
      port INTEGER,
      ip TEXT,
      version TEXT,
      operator TEXT,
      location TEXT,
      lat REAL,
      lon REAL,
      freq_bands TEXT,
      access TEXT,
      online_status TEXT,
      source TEXT,
      domain_id TEXT,
      batch_id TEXT,
      first_seen TEXT,
      updated_at TEXT
    );
    CREATE TABLE edges (
      src_kind TEXT NOT NULL,
      src_id TEXT NOT NULL,
      rel TEXT NOT NULL,
      dst_kind TEXT NOT NULL,
      dst_id TEXT NOT NULL,
      confidence REAL,
      source TEXT,
      first_seen TEXT,
      PRIMARY KEY (src_kind, src_id, rel, dst_kind, dst_id)
    );
  `);
  database.prepare(
    `INSERT INTO pages (
       url_hash, url, normalized_url, domain, final_url, status, http_status,
       content_type, raw_html_path, title, text, fetched_at, content_hash, fetch_count
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'page-hash-a',
    'https://example.test/a',
    'https://example.test/a',
    'example.test',
    'https://example.test/a',
    'ok',
    200,
    'text/html',
    '/legacy/pages/a.html',
    'Page A',
    'Legacy document body A',
    '2026-07-22T00:00:00.000Z',
    'a'.repeat(64),
    1,
  );
  database.prepare('INSERT INTO links VALUES (?, ?, ?, ?, ?)').run(
    'page-hash-a',
    'https://example.test/b',
    'next',
    'follow',
    0.8,
  );
  database.prepare('INSERT INTO page_labels VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'page-hash-a',
    'deepseek',
    1,
    'receiver',
    0,
    null,
    'primary',
    'Radio A',
    0.91,
    'fixture evidence A',
    'deepseek-v4-flash',
    '2026-07-22T00:01:00.000Z',
    '{"fixture":"a"}',
  );
  database.prepare(
    `INSERT INTO entities (
       entity_id, canonical, kind, layer, category, aliases, description,
       purpose, homepage, vendor_or_org, repo_url, license, lang,
       first_seen_page, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'entity-radio-a',
    'Radio A',
    'software',
    'net',
    'sdr_rx',
    '["Receiver A","Radio-A"]',
    'Fixture radio',
    'Receive signals',
    'https://example.test/radio-a',
    'Example Org',
    'https://example.test/repo',
    'MIT',
    'TypeScript',
    'page-hash-a',
    '2026-07-22T00:02:00.000Z',
  );
  database.prepare('INSERT INTO entity_aliases VALUES (?, ?)').run('receiver a', 'entity-radio-a');
  database.prepare('INSERT INTO asset_instances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'instance-a',
    'entity-radio-a',
    'Radio A',
    'https://example.test/a',
    'example.test',
    443,
    '192.0.2.10',
    '1.0',
    'N0CALL',
    'Test Lab',
    0,
    0,
    '["HF"]',
    'open',
    'online',
    'extract',
    'radio',
    'batch-a',
    '2026-07-22T00:03:00.000Z',
    '2026-07-22T00:04:00.000Z',
  );
  database.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'entity',
    'entity-radio-a',
    'has_instance',
    'asset',
    'instance-a',
    0.95,
    'extract',
    '2026-07-22T00:05:00.000Z',
  );

  database.pragma('wal_checkpoint(TRUNCATE)');
  database.prepare(
    `INSERT INTO pages (
       url_hash, url, normalized_url, domain, status, http_status, content_type,
       title, text, fetched_at, content_hash, fetch_count
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'page-hash-b',
    'https://example.test/b',
    'https://example.test/b',
    'example.test',
    'ok',
    200,
    'text/html',
    'Page B',
    'Legacy document body B from WAL',
    '2026-07-22T01:00:00.000Z',
    'b'.repeat(64),
    2,
  );
  database.prepare('INSERT INTO page_labels VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'page-hash-b',
    'glm',
    0,
    null,
    1,
    'directory',
    'secondary',
    null,
    0.72,
    'fixture evidence B',
    'glm-4',
    '2026-07-22T01:01:00.000Z',
    '{"fixture":"b"}',
  );
  database.prepare('INSERT INTO asset_instances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'instance-orphan',
    null,
    'Unknown Receiver',
    'https://example.test/b',
    'example.test',
    8443,
    null,
    null,
    null,
    null,
    null,
    null,
    '[]',
    'unknown',
    'unknown',
    'directory',
    null,
    'batch-b',
    '2026-07-22T01:03:00.000Z',
    '2026-07-22T01:04:00.000Z',
  );
  database.prepare('INSERT INTO asset_instances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'instance-orphan-2',
    null,
    'Unknown Receiver',
    'https://example.test/b',
    'example.test',
    9443,
    null,
    null,
    null,
    null,
    null,
    null,
    '[]',
    'unknown',
    'unknown',
    'directory',
    null,
    'batch-b',
    '2026-07-22T01:03:00.000Z',
    '2026-07-22T01:04:00.000Z',
  );
  database.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'asset',
    'instance-a',
    'in_domain',
    'domain',
    'radio',
    null,
    'backfill',
    '2026-07-22T01:05:00.000Z',
  );
  database.exec(`
    CREATE TABLE write_audit (table_name TEXT NOT NULL, operation TEXT NOT NULL);
    CREATE TRIGGER audit_pages_update AFTER UPDATE ON pages
      BEGIN INSERT INTO write_audit VALUES ('pages', 'update'); END;
    CREATE TRIGGER audit_pages_delete AFTER DELETE ON pages
      BEGIN INSERT INTO write_audit VALUES ('pages', 'delete'); END;
    CREATE TRIGGER audit_entities_update AFTER UPDATE ON entities
      BEGIN INSERT INTO write_audit VALUES ('entities', 'update'); END;
    CREATE TRIGGER audit_instances_update AFTER UPDATE ON asset_instances
      BEGIN INSERT INTO write_audit VALUES ('asset_instances', 'update'); END;
    CREATE TRIGGER audit_edges_update AFTER UPDATE ON edges
      BEGIN INSERT INTO write_audit VALUES ('edges', 'update'); END;
  `);
  return database;
}

function snapshotTarget(database: SqliteConnection): string {
  const tables = [
    'resources',
    'resource_sources',
    'artifacts',
    'documents',
    'document_labels',
    'entities',
    'entity_aliases',
    'entity_instances',
    'relation_assertions',
    'relation_projection',
  ];
  return JSON.stringify(
    Object.fromEntries(
      tables.map((table) => [
        table,
        database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ]),
    ),
  );
}

describe('Legacy A to Next B migration', () => {
  it('从活动 WAL 生成只读快照，显式迁移核心数据且重复执行不漂移', async () => {
    const directory = temporaryDirectory();
    const sourcePath = join(directory, 'legacy.db');
    const firstSnapshotPath = join(directory, 'legacy-first.snapshot.db');
    const secondSnapshotPath = join(directory, 'legacy-second.snapshot.db');
    const targetPath = join(directory, 'next.db');
    const source = createLegacyFixture(sourcePath);
    const target = openSqliteConnection({ filename: targetPath, mode: 'read-write' });
    openDatabases.push(target);

    expect(existsSync(`${sourcePath}-wal`)).toBe(true);
    const first = await migrateLegacyDatabase({
      sourcePath,
      snapshotPath: firstSnapshotPath,
      target,
    });

    expect(first.sourceCounts).toEqual({
      pages: 2,
      links: 1,
      pageLabels: 2,
      entities: 1,
      entityAliases: 1,
      instances: 3,
      relations: 2,
    });
    expect(first.mappedCounts).toMatchObject({
      resources: 2,
      artifacts: 2,
      documents: 2,
      documentLabels: 2,
      entities: 1,
      instances: 3,
      relations: 2,
      placeholderEntities: 2,
    });
    expect(first.unmapped).toEqual({ links: [], pageLabels: [], entityAliases: [] });
    expect(existsSync(firstSnapshotPath)).toBe(true);
    expect(source.prepare('SELECT * FROM write_audit').all()).toEqual([]);
    expect(source.prepare('SELECT COUNT(*) AS count FROM pages').get()).toEqual({ count: 2 });

    const resources = target
      .prepare('SELECT resource_id, locator_json, metadata_json FROM resources ORDER BY canonical_key')
      .all() as Array<{ resource_id: string; locator_json: string; metadata_json: string }>;
    expect(resources.map((row) => row.resource_id)).toEqual([
      expect.stringMatching(/^resource_[0-9A-HJKMNP-TV-Z]{26}$/),
      expect.stringMatching(/^resource_[0-9A-HJKMNP-TV-Z]{26}$/),
    ]);
    expect(resources.map((row) => JSON.parse(row.locator_json))).toEqual([
      { url: 'https://example.test/a' },
      { url: 'https://example.test/b' },
    ]);
    expect(resources.map((row) => JSON.parse(row.metadata_json).legacy.urlHash)).toEqual([
      'page-hash-a',
      'page-hash-b',
    ]);
    expect(
      target.prepare('SELECT text_storage_ref FROM documents ORDER BY text_storage_ref').all(),
    ).toEqual([
      { text_storage_ref: 'legacy-a://pages/page-hash-a/text' },
      { text_storage_ref: 'legacy-a://pages/page-hash-b/text' },
    ]);
    expect(
      target
        .prepare('SELECT classifier_name, label_value FROM document_labels ORDER BY classifier_name')
        .all(),
    ).toEqual([
      {
        classifier_name: 'deepseek',
        label_value: JSON.stringify({
          isAsset: true,
          assetType: 'receiver',
          isDiscovery: false,
          discoveryType: null,
          role: 'primary',
          entityName: 'Radio A',
        }),
      },
      {
        classifier_name: 'glm',
        label_value: JSON.stringify({
          isAsset: false,
          assetType: null,
          isDiscovery: true,
          discoveryType: 'directory',
          role: 'secondary',
          entityName: null,
        }),
      },
    ]);
    expect(target.prepare("SELECT entity_id FROM entities WHERE metadata_json LIKE '%entities%' ORDER BY entity_id").all()).toEqual([
      { entity_id: 'entity-radio-a' },
    ]);
    expect(target.prepare('SELECT instance_id FROM entity_instances ORDER BY instance_id').all()).toEqual([
      { instance_id: 'instance-a' },
      { instance_id: 'instance-orphan' },
      { instance_id: 'instance-orphan-2' },
    ]);
    expect(target.prepare('SELECT source_count FROM relation_projection ORDER BY predicate').all()).toEqual([
      { source_count: 1 },
      { source_count: 1 },
    ]);

    const beforeRepeat = snapshotTarget(target);
    const second = await migrateLegacyDatabase({
      sourcePath,
      snapshotPath: secondSnapshotPath,
      target,
    });
    expect(second.sourceCounts).toEqual(first.sourceCounts);
    expect(second.mappedCounts).toEqual(first.mappedCounts);
    expect(snapshotTarget(target)).toBe(beforeRepeat);
    expect(source.prepare('SELECT * FROM write_audit').all()).toEqual([]);

    const comparison = compareLegacySnapshotToNext(secondSnapshotPath, target);
    expect(comparison.equal).toBe(true);
    expect(comparison.mappings.map((mapping) => mapping.name)).toEqual([
      'page-resource-url',
      'page-artifact-id',
      'page-document-id',
      'page-label',
      'entity-id',
      'instance-id',
      'relation-key',
    ]);
    expect(
      comparison.mappings.every(
        (mapping) =>
          mapping.missingKeys.length === 0 &&
          mapping.mismatchedKeys.length === 0 &&
          mapping.unexpectedKeys.length === 0,
      ),
    ).toBe(true);

    const cli = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'tools/parity/compare-db.ts',
        '--legacy',
        secondSnapshotPath,
        '--next',
        targetPath,
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    expect(cli.stderr).toBe('');
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ version: 1, equal: true });

    target.prepare("DELETE FROM document_labels WHERE classifier_name = 'glm'").run();
    const drift = compareLegacySnapshotToNext(secondSnapshotPath, target);
    const labelDrift = drift.mappings.find((mapping) => mapping.name === 'page-label');
    expect(drift.equal).toBe(false);
    expect(labelDrift?.missingKeys).toEqual([JSON.stringify(['page-hash-b', 'glm'])]);
  });

  it('Legacy 核心表缺失时拒绝迁移且 B 不留下业务数据', async () => {
    const directory = temporaryDirectory();
    const sourcePath = join(directory, 'incomplete.db');
    const snapshotPath = join(directory, 'incomplete.snapshot.db');
    const target = openSqliteConnection({
      filename: join(directory, 'next.db'),
      mode: 'read-write',
    });
    openDatabases.push(target);
    const source = new Database(sourcePath);
    openDatabases.push(source);
    source.exec('CREATE TABLE pages (url_hash TEXT PRIMARY KEY, url TEXT NOT NULL)');

    await expect(migrateLegacyDatabase({ sourcePath, snapshotPath, target })).rejects.toThrow(
      expect.objectContaining({ code: 'LEGACY_SCHEMA_UNSUPPORTED' }),
    );
    expect(target.prepare('SELECT COUNT(*) AS count FROM resources').get()).toEqual({ count: 0 });
    expect(target.prepare('SELECT COUNT(*) AS count FROM entities').get()).toEqual({ count: 0 });
  });
});
