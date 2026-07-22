import { AppError, isAppError, type JsonValue } from '../../../domain/errors.js';
import {
  relationAssertionSchema,
  relationProjectionSchema,
  type RelationAssertion,
  type RelationProjection,
} from '../../../domain/relations.js';
import type { SqliteConnection } from '../connection.js';

interface RelationAssertionRow {
  producer_key: string;
  subject_key: string;
  predicate: string;
  object_key: string;
  confidence: number;
  evidence_json: string;
  asserted_at: string;
}

interface RelationProjectionRow {
  subject_key: string;
  predicate: string;
  object_key: string;
  confidence: number;
  source_count: number;
  updated_at: string;
}

function relationError(
  code: string,
  message: string,
  cause?: unknown,
  retryable = false,
): never {
  throw new AppError({ code, message, retryable, cause });
}

function freezeJson(value: JsonValue): JsonValue {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) freezeJson(nested);
    Object.freeze(value);
  }
  return value;
}

function assertionKey(assertion: RelationAssertion): string {
  return JSON.stringify([assertion.subjectKey, assertion.predicate, assertion.objectKey]);
}

export class SqliteRelationRepository {
  constructor(private readonly database: SqliteConnection) {}

  replaceProducerAssertions(
    producerKey: string,
    assertions: readonly RelationAssertion[],
  ): void {
    if (!producerKey.trim()) {
      relationError('RELATION_PRODUCER_INVALID', 'producerKey 不能为空');
    }
    const keys = new Set<string>();
    const parsedAssertions = assertions.map((assertion) => {
      const parsed = relationAssertionSchema.parse(assertion);
      if (parsed.producerKey !== producerKey) {
        relationError(
          'RELATION_PRODUCER_MISMATCH',
          `assertion producerKey 与替换目标不一致: ${parsed.producerKey}`,
        );
      }
      const key = assertionKey(parsed);
      if (keys.has(key)) {
        relationError('RELATION_ASSERTION_DUPLICATE', '同一 producer 的 relation assertion 重复');
      }
      keys.add(key);
      return parsed;
    });

    this.writeTransaction(() => {
      this.database
        .prepare<[string]>('DELETE FROM relation_assertions WHERE producer_key = ?')
        .run(producerKey);
      const insert = this.database.prepare<
        [string, string, string, string, number, string, string]
      >(
        `INSERT INTO relation_assertions (
           producer_key, subject_key, predicate, object_key,
           confidence, evidence_json, asserted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const assertion of parsedAssertions) {
        insert.run(
          assertion.producerKey,
          assertion.subjectKey,
          assertion.predicate,
          assertion.objectKey,
          assertion.confidence,
          JSON.stringify(assertion.evidence),
          assertion.assertedAt,
        );
      }
      this.rebuildProjectionRows();
    });
  }

  rebuildProjection(): void {
    this.writeTransaction(() => this.rebuildProjectionRows());
  }

  listAssertions(): readonly RelationAssertion[] {
    return Object.freeze(
      this.database
        .prepare<[], RelationAssertionRow>(
          `SELECT * FROM relation_assertions
           ORDER BY producer_key, subject_key, predicate, object_key`,
        )
        .all()
        .map((row) => {
          const assertion = relationAssertionSchema.parse({
            producerKey: row.producer_key,
            subjectKey: row.subject_key,
            predicate: row.predicate,
            objectKey: row.object_key,
            confidence: row.confidence,
            evidence: JSON.parse(row.evidence_json),
            assertedAt: row.asserted_at,
          });
          freezeJson(assertion.evidence);
          return Object.freeze(assertion);
        }),
    );
  }

  listProjection(): readonly RelationProjection[] {
    return Object.freeze(
      this.database
        .prepare<[], RelationProjectionRow>(
          `SELECT * FROM relation_projection
           ORDER BY subject_key, predicate, object_key`,
        )
        .all()
        .map((row) =>
          Object.freeze(
            relationProjectionSchema.parse({
              subjectKey: row.subject_key,
              predicate: row.predicate,
              objectKey: row.object_key,
              confidence: row.confidence,
              sourceCount: row.source_count,
              updatedAt: row.updated_at,
            }),
          ),
        ),
    );
  }

  private rebuildProjectionRows(): void {
    this.database.exec('DELETE FROM relation_projection');
    this.database.exec(`
      INSERT INTO relation_projection (
        subject_key, predicate, object_key, confidence, source_count, updated_at
      )
      SELECT
        subject_key,
        predicate,
        object_key,
        MAX(confidence),
        COUNT(DISTINCT producer_key),
        MAX(asserted_at)
      FROM relation_assertions
      GROUP BY subject_key, predicate, object_key
    `);
  }

  private writeTransaction<Result>(operation: () => Result): Result {
    try {
      return this.database.transaction(operation).immediate();
    } catch (cause) {
      if (isAppError(cause)) throw cause;
      const sqliteCode =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '';
      relationError(
        'RELATION_REPOSITORY_WRITE_FAILED',
        'relation repository 事务失败',
        cause,
        sqliteCode === 'SQLITE_BUSY',
      );
    }
  }
}
