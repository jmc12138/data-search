import type { SqliteDatabase } from '../storage/database.js';

export interface PublishMapInput {
  sourceId: string;
  tableName: string;
  sourceKey: string;
  targetKey: string;
  sourceUpdatedAt?: string | null;
  contentHash: string;
  batchId: string;
  publishedAt: string;
}

export function recordPublishMap(db: SqliteDatabase, input: PublishMapInput): void {
  db.prepare(
    `INSERT INTO publish_record_map
      (source_id, table_name, source_key, target_key, source_updated_at, content_hash, last_batch_id, published_at)
     VALUES (@sourceId, @tableName, @sourceKey, @targetKey, @sourceUpdatedAt, @contentHash, @batchId, @publishedAt)
     ON CONFLICT(source_id, table_name, source_key) DO UPDATE SET
       target_key=excluded.target_key,
       source_updated_at=excluded.source_updated_at,
       content_hash=excluded.content_hash,
       last_batch_id=excluded.last_batch_id,
       published_at=excluded.published_at`,
  ).run(input);
}

export interface PublishedHistoryInput {
  tableName: string;
  targetKey: string;
  oldContentHash?: string | null;
  newContentHash: string;
  oldSourceId?: string | null;
  newSourceId: string;
  oldBusinessAt?: string | null;
  newBusinessAt?: string | null;
  valueSummary?: string | null;
  batchId: string;
  createdAt: string;
}

export function recordPublishedHistory(db: SqliteDatabase, input: PublishedHistoryInput): void {
  db.prepare(
    `INSERT INTO published_record_history
      (table_name, target_key, old_content_hash, new_content_hash, old_source_id, new_source_id,
       old_business_at, new_business_at, value_summary, batch_id, created_at)
     VALUES (@tableName, @targetKey, @oldContentHash, @newContentHash, @oldSourceId, @newSourceId,
             @oldBusinessAt, @newBusinessAt, @valueSummary, @batchId, @createdAt)`,
  ).run(input);
}

export interface PublishConflictInput {
  sourceId: string;
  tableName: string;
  sourceKey: string;
  targetKey?: string | null;
  conflictType: string;
  fieldSummary?: string | null;
  batchId: string;
  createdAt: string;
}

export function recordConflict(db: SqliteDatabase, input: PublishConflictInput): void {
  db.prepare(
    `INSERT INTO publish_conflicts
      (source_id, table_name, source_key, target_key, conflict_type, field_summary, batch_id, created_at)
     VALUES (@sourceId, @tableName, @sourceKey, @targetKey, @conflictType, @fieldSummary, @batchId, @createdAt)`,
  ).run(input);
}
