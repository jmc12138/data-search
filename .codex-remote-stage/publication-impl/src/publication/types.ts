import type { SqliteDatabase } from '../storage/database.js';

export type PublishEventType = 'page_bundle' | 'entity_bundle' | 'reference_data' | 'run_snapshot';

export interface PublishEvent {
  seq: number;
  runId: string | null;
  eventType: PublishEventType;
  aggregateKey: string;
  createdAt: string;
}

export interface OutboxBatch {
  events: PublishEvent[];
  fromSeq: number;
  toSeq: number;
  maxSeq: number;
  backlog: number;
}

export type SqlRow = Record<string, unknown>;

export interface PageBundle {
  page: SqlRow;
  links: SqlRow[];
  labels: SqlRow[];
  extraction: SqlRow | null;
  pageEntities: SqlRow[];
  aggregator: SqlRow | null;
  aggregatorSummary: SqlRow | null;
}

export interface EntityBundle {
  entity: SqlRow;
  aliases: SqlRow[];
  pageEntities: SqlRow[];
  domains: SqlRow[];
  instances: SqlRow[];
  githubRepo: SqlRow | null;
  protocolSummary: SqlRow | null;
  domainSummaries: SqlRow[];
}

export interface ReferenceBundle {
  domains: SqlRow[];
  categories: SqlRow[];
  domainLabels: SqlRow[];
}

export interface RunSnapshot extends SqlRow {
  run_id: string;
  status: string | null;
  report_json: string | null;
  llm_usd: number;
  serper_calls: number;
}

export interface PublishContext {
  sourceId: string;
  batchId: string;
  sourceDb: SqliteDatabase;
  targetDb: SqliteDatabase;
}
