import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { artifactId, documentId, instant, resourceId } from '../../src/domain/ids.js';
import { createArtifact, documentSchema, resourceSchema } from '../../src/domain/resources.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteResourceRepository } from '../../src/infrastructure/sqlite/repositories/resource-repository.js';

const RESOURCE_1 = resourceId('resource_01J00000000000000000000000');
const RESOURCE_2 = resourceId('resource_01J00000000000000000000001');
const ARTIFACT_1 = artifactId('artifact_01J00000000000000000000000');
const ARTIFACT_2 = artifactId('artifact_01J00000000000000000000001');
const DOCUMENT_1 = documentId('document_01J00000000000000000000000');
const DOCUMENT_2 = documentId('document_01J00000000000000000000001');
const T0 = instant('2026-07-23T00:00:00.000Z');
const T1 = instant('2026-07-23T00:00:01.000Z');

const temporaryDirectories: string[] = [];
const openConnections: SqliteConnection[] = [];

afterEach(() => {
  for (const connection of openConnections.splice(0)) {
    if (connection.open) connection.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function setup(): {
  database: SqliteConnection;
  repository: SqliteResourceRepository;
} {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-resource-'));
  temporaryDirectories.push(directory);
  const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
  openConnections.push(database);
  migrateDatabase(database);
  return { database, repository: new SqliteResourceRepository(database) };
}

function urlResource(input: {
  id: typeof RESOURCE_1;
  sourceKind: string;
  sourceKey: string;
  discoveredAt?: typeof T0;
}) {
  return resourceSchema.parse({
    schemaVersion: 1,
    resourceId: input.id,
    kind: 'url',
    canonicalKey: 'url:https://example.com/manual',
    locator: { url: 'https://example.com/manual' },
    discoveredAt: input.discoveredAt ?? T0,
    source: { kind: input.sourceKind, key: input.sourceKey },
    metadata: { fixture: true },
  });
}

function baseArtifact() {
  return createArtifact({
    schemaVersion: 1,
    artifactId: ARTIFACT_1,
    resourceId: RESOURCE_1,
    contentHash: `sha256:${'a'.repeat(64)}`,
    mediaType: 'text/plain',
    byteLength: 100,
    storageKey: 'artifacts/aa/content.txt',
    collectedAt: T0,
    metadata: { status: 200 },
  });
}

describe('SqliteResourceRepository', () => {
  it('按 kind + canonical key 去重 Resource 并保留全部 source', () => {
    const { database, repository } = setup();
    const first = repository.putResource(
      urlResource({ id: RESOURCE_1, sourceKind: 'seed', sourceKey: 'seed:one' }),
    );
    const duplicate = repository.putResource(
      urlResource({
        id: RESOURCE_2,
        sourceKind: 'search',
        sourceKey: 'search:one',
        discoveredAt: T1,
      }),
    );

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(duplicate.stored.resource.resourceId).toBe(RESOURCE_1);
    expect(duplicate.stored.sources).toEqual([
      { kind: 'search', key: 'search:one', firstSeenAt: T1, lastSeenAt: T1 },
      { kind: 'seed', key: 'seed:one', firstSeenAt: T0, lastSeenAt: T0 },
    ]);
    expect(
      database.prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM resources').get()
        ?.count,
    ).toBe(1);
  });

  it('Artifact 按内容 hash 去重且已存在行不可变', () => {
    const { repository } = setup();
    repository.putResource(
      urlResource({ id: RESOURCE_1, sourceKind: 'seed', sourceKey: 'seed:one' }),
    );
    const artifact = baseArtifact();
    const first = repository.putArtifact(artifact);
    const duplicateHash = repository.putArtifact(
      createArtifact({ ...artifact, artifactId: ARTIFACT_2 }),
    );

    expect(first.created).toBe(true);
    expect(duplicateHash.created).toBe(false);
    expect(duplicateHash.artifact.artifactId).toBe(ARTIFACT_1);
    expect(() =>
      repository.putArtifact(
        createArtifact({
          ...artifact,
          contentHash: `sha256:${'b'.repeat(64)}`,
          storageKey: 'artifacts/bb/content.txt',
        }),
      ),
    ).toThrow(expect.objectContaining({ code: 'ARTIFACT_IMMUTABLE_CONFLICT' }));
    expect(repository.getArtifact(ARTIFACT_1)?.contentHash).toBe(`sha256:${'a'.repeat(64)}`);
  });

  it('同一 Artifact 支持多个 parser version，正文只保存 storage ref', () => {
    const { database, repository } = setup();
    repository.putResource(
      urlResource({ id: RESOURCE_1, sourceKind: 'seed', sourceKey: 'seed:one' }),
    );
    repository.putArtifact(baseArtifact());
    const largeText = `UNIQUE-LARGE-TEXT-MARKER\n${'x'.repeat(1024 * 1024)}`;
    const documentV1 = documentSchema.parse({
      schemaVersion: 1,
      documentId: DOCUMENT_1,
      artifactId: ARTIFACT_1,
      parser: { name: 'plain-text', version: '1.0.0' },
      title: 'Fixture',
      text: largeText,
      links: [],
      mediaType: 'text/plain',
      language: 'en',
      metadata: {},
      createdAt: T0,
    });
    const documentV2 = documentSchema.parse({
      ...documentV1,
      documentId: DOCUMENT_2,
      parser: { name: 'plain-text', version: '2.0.0' },
      createdAt: T1,
    });

    const first = repository.putDocument({
      document: documentV1,
      textStorageRef: 'documents/doc-1.txt',
    });
    const duplicate = repository.putDocument({
      document: documentV1,
      textStorageRef: 'documents/doc-1.txt',
    });
    const secondVersion = repository.putDocument({
      document: documentV2,
      textStorageRef: 'documents/doc-2.txt',
    });
    const columns = database
      .pragma('table_info(documents)') as Array<{ name: string }>;
    const serialized = database.serialize();

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(secondVersion.created).toBe(true);
    expect(repository.listDocuments(ARTIFACT_1)).toHaveLength(2);
    expect(repository.getDocument(DOCUMENT_1)).toMatchObject({
      text: {
        storageRef: 'documents/doc-1.txt',
        byteLength: Buffer.byteLength(largeText),
      },
    });
    expect(columns.map((column) => column.name)).not.toContain('text');
    expect(serialized.includes(Buffer.from('UNIQUE-LARGE-TEXT-MARKER'))).toBe(false);
  });
});
