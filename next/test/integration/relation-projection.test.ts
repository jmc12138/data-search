import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { instant } from '../../src/domain/ids.js';
import { relationAssertionSchema } from '../../src/domain/relations.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteRelationRepository } from '../../src/infrastructure/sqlite/repositories/relation-repository.js';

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
  repository: SqliteRelationRepository;
} {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-relations-'));
  temporaryDirectories.push(directory);
  const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
  openConnections.push(database);
  migrateDatabase(database);
  return { database, repository: new SqliteRelationRepository(database) };
}

function assertion(input: {
  producer: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  at?: typeof T0;
}) {
  return relationAssertionSchema.parse({
    producerKey: input.producer,
    subjectKey: input.subject,
    predicate: input.predicate,
    objectKey: input.object,
    confidence: input.confidence,
    evidence: { fixture: input.producer },
    assertedAt: input.at ?? T0,
  });
}

describe('SqliteRelationRepository', () => {
  it('producer 只替换自身 assertions，其他来源和聚合关系不受影响', () => {
    const { repository } = setup();
    repository.replaceProducerAssertions('extractor:a', [
      assertion({
        producer: 'extractor:a',
        subject: 'entity:a',
        predicate: 'uses',
        object: 'protocol:x',
        confidence: 0.7,
      }),
      assertion({
        producer: 'extractor:a',
        subject: 'entity:a',
        predicate: 'old',
        object: 'value:old',
        confidence: 0.8,
      }),
    ]);
    repository.replaceProducerAssertions('extractor:b', [
      assertion({
        producer: 'extractor:b',
        subject: 'entity:a',
        predicate: 'uses',
        object: 'protocol:x',
        confidence: 0.9,
        at: T1,
      }),
      assertion({
        producer: 'extractor:b',
        subject: 'entity:b',
        predicate: 'runs',
        object: 'software:y',
        confidence: 0.6,
      }),
    ]);

    repository.replaceProducerAssertions('extractor:a', [
      assertion({
        producer: 'extractor:a',
        subject: 'entity:a',
        predicate: 'new',
        object: 'value:new',
        confidence: 0.5,
      }),
    ]);

    expect(repository.listAssertions().map((entry) => entry.producerKey)).toEqual([
      'extractor:a',
      'extractor:b',
      'extractor:b',
    ]);
    expect(repository.listProjection()).toEqual([
      {
        subjectKey: 'entity:a',
        predicate: 'new',
        objectKey: 'value:new',
        confidence: 0.5,
        sourceCount: 1,
        updatedAt: T0,
      },
      {
        subjectKey: 'entity:a',
        predicate: 'uses',
        objectKey: 'protocol:x',
        confidence: 0.9,
        sourceCount: 1,
        updatedAt: T1,
      },
      {
        subjectKey: 'entity:b',
        predicate: 'runs',
        objectKey: 'software:y',
        confidence: 0.6,
        sourceCount: 1,
        updatedAt: T0,
      },
    ]);
  });

  it('多个 producer 的同一关系正确聚合，projection 可重复重建', () => {
    const { database, repository } = setup();
    repository.replaceProducerAssertions('extractor:a', [
      assertion({
        producer: 'extractor:a',
        subject: 'entity:a',
        predicate: 'uses',
        object: 'protocol:x',
        confidence: 0.7,
      }),
    ]);
    repository.replaceProducerAssertions('extractor:b', [
      assertion({
        producer: 'extractor:b',
        subject: 'entity:a',
        predicate: 'uses',
        object: 'protocol:x',
        confidence: 0.9,
        at: T1,
      }),
    ]);
    const expected = repository.listProjection();

    database.exec('DELETE FROM relation_projection');
    repository.rebuildProjection();
    const firstRebuild = repository.listProjection();
    repository.rebuildProjection();
    const secondRebuild = repository.listProjection();

    expect(expected).toEqual([
      {
        subjectKey: 'entity:a',
        predicate: 'uses',
        objectKey: 'protocol:x',
        confidence: 0.9,
        sourceCount: 2,
        updatedAt: T1,
      },
    ]);
    expect(firstRebuild).toEqual(expected);
    expect(secondRebuild).toEqual(expected);
  });

  it('producerKey 不匹配时整次替换失败并保留旧 assertions', () => {
    const { repository } = setup();
    const original = assertion({
      producer: 'extractor:a',
      subject: 'entity:a',
      predicate: 'uses',
      object: 'protocol:x',
      confidence: 0.7,
    });
    repository.replaceProducerAssertions('extractor:a', [original]);

    expect(() =>
      repository.replaceProducerAssertions('extractor:a', [
        assertion({
          producer: 'extractor:b',
          subject: 'entity:b',
          predicate: 'runs',
          object: 'software:y',
          confidence: 0.6,
        }),
      ]),
    ).toThrow(expect.objectContaining({ code: 'RELATION_PRODUCER_MISMATCH' }));
    expect(repository.listAssertions()).toEqual([original]);
  });
});
