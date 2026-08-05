import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../storage/database.js';
import { entityNaturalKey, instanceNaturalKey, stableContentHash } from './keys.js';
import { recordConflict, recordPublishMap } from './audit.js';
import type { PublishContext, SqlRow } from './types.js';

export interface TargetEntity {
  targetEntityId: string;
  created: boolean;
  naturalKey: string;
}

export function resolveTargetEntity(ctx: PublishContext, sourceEntity: SqlRow): TargetEntity {
  const sourceEntityId = String(sourceEntity.entity_id ?? '').trim();
  if (!sourceEntityId) throw new Error('source entity_id is required');
  const mapped = ctx.targetDb.prepare(
    'SELECT target_entity_id AS targetEntityId, natural_key AS naturalKey FROM publish_entity_map WHERE source_id=? AND source_entity_id=?',
  ).get(ctx.sourceId, sourceEntityId) as { targetEntityId: string; naturalKey: string } | undefined;
  if (mapped) return { targetEntityId: mapped.targetEntityId, created: false, naturalKey: mapped.naturalKey };

  const kind = String(sourceEntity.kind ?? 'unknown');
  const canonical = String(sourceEntity.canonical_norm ?? sourceEntity.canonical ?? sourceEntityId);
  const naturalKey = entityNaturalKey(kind, canonical);
  const byNatural = ctx.targetDb.prepare(
    'SELECT entity_id AS entityId FROM entities WHERE kind=? AND canonical_norm=? LIMIT 1',
  ).get(kind, canonical) as { entityId: string } | undefined;
  const sourceIdUsed = ctx.targetDb.prepare('SELECT entity_id AS entityId FROM entities WHERE entity_id=?').get(sourceEntityId) as
    | { entityId: string }
    | undefined;
  const targetEntityId = byNatural?.entityId ?? (sourceIdUsed ? randomUUID() : sourceEntityId);
  const created = !byNatural && !sourceIdUsed;

  ctx.targetDb.prepare(
    `INSERT INTO publish_entity_map
      (source_id, source_entity_id, target_entity_id, natural_key, mapped_at, last_batch_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_id, source_entity_id) DO UPDATE SET
       target_entity_id=excluded.target_entity_id,
       natural_key=excluded.natural_key,
       mapped_at=excluded.mapped_at,
       last_batch_id=excluded.last_batch_id`,
  ).run(ctx.sourceId, sourceEntityId, targetEntityId, naturalKey, new Date().toISOString(), ctx.batchId);
  return { targetEntityId, created, naturalKey };
}

export function recordEntityMap(ctx: PublishContext, sourceEntity: SqlRow, targetEntityId: string): void {
  const sourceEntityId = String(sourceEntity.entity_id);
  const naturalKey = entityNaturalKey(
    String(sourceEntity.kind ?? 'unknown'),
    String(sourceEntity.canonical_norm ?? sourceEntity.canonical ?? sourceEntityId),
  );
  ctx.targetDb.prepare(
    `INSERT INTO publish_entity_map
      (source_id, source_entity_id, target_entity_id, natural_key, mapped_at, last_batch_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_id, source_entity_id) DO UPDATE SET
       target_entity_id=excluded.target_entity_id,
       natural_key=excluded.natural_key,
       mapped_at=excluded.mapped_at,
       last_batch_id=excluded.last_batch_id`,
  ).run(ctx.sourceId, sourceEntityId, targetEntityId, naturalKey, new Date().toISOString(), ctx.batchId);
}

export function findTargetInstance(ctx: PublishContext, sourceInstance: SqlRow): SqlRow | null {
  const wanted = instanceNaturalKey({
    url: sourceInstance.url as string | null,
    host: sourceInstance.host as string | null,
    port: sourceInstance.port as number | null,
    instanceId: sourceInstance.instance_id as string | null,
  });
  const rows = ctx.targetDb.prepare('SELECT * FROM asset_instances').all() as SqlRow[];
  return rows.find((candidate) => instanceNaturalKey({
    url: candidate.url as string | null,
    host: candidate.host as string | null,
    port: candidate.port as number | null,
    instanceId: candidate.instance_id as string | null,
  }) === wanted) ?? null;
}

export function instanceContentHash(sourceInstance: SqlRow): string {
  return stableContentHash(sourceInstance);
}

export function reportIdentityConflict(
  ctx: PublishContext,
  tableName: string,
  sourceKey: string,
  targetKey: string | null,
  fieldSummary: string,
): void {
  recordConflict(ctx.targetDb, {
    sourceId: ctx.sourceId,
    tableName,
    sourceKey,
    targetKey,
    conflictType: 'identity_conflict',
    fieldSummary,
    batchId: ctx.batchId,
    createdAt: new Date().toISOString(),
  });
}

export function recordEntitySource(ctx: PublishContext, sourceEntity: SqlRow, targetEntityId: string, contentHash: string): void {
  recordPublishMap(ctx.targetDb, {
    sourceId: ctx.sourceId,
    tableName: 'entities',
    sourceKey: String(sourceEntity.entity_id),
    targetKey: targetEntityId,
    sourceUpdatedAt: (sourceEntity.updated_at as string | null) ?? null,
    contentHash,
    batchId: ctx.batchId,
    publishedAt: new Date().toISOString(),
  });
}
