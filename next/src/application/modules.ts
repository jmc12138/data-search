import type { z } from 'zod';
import type { JsonValue } from '../domain/errors.js';
import type { AttemptId, Instant, RunId, WorkId } from '../domain/ids.js';
import type { Money } from '../domain/money.js';

export const RESOURCE_CLASSES = [
  'network-static',
  'browser-render',
  'classifier-local',
  'embedding-local',
  'llm-paid',
  'search-paid',
  'sqlite-write',
] as const;

export type ResourceClass = (typeof RESOURCE_CLASSES)[number];

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
}

export interface TaskUsageEvent {
  readonly provider: string;
  readonly providerRequestId: string;
  readonly operation: string;
  readonly inputUnits: number;
  readonly outputUnits: number;
  readonly amount: Money;
  readonly occurredAt: Instant;
  readonly metadata: JsonValue;
}

export interface TaskUsageRecorder {
  record(input: TaskUsageEvent): void;
}

export interface TaskContext {
  readonly runId: RunId;
  readonly workId: WorkId;
  readonly attemptId: AttemptId;
  readonly signal: AbortSignal;
  readonly usage?: TaskUsageRecorder;
}

export interface NewWorkItem {
  readonly taskKind: string;
  readonly payloadVersion: number;
  readonly subjectKey: string;
  readonly payload: JsonValue;
}

export interface TaskDefinition<Payload, Result> {
  readonly kind: string;
  readonly payloadVersion: number;
  readonly payloadSchema: z.ZodType<Payload, z.ZodTypeDef, any>;
  readonly resultSchema: z.ZodType<Result, z.ZodTypeDef, any>;
  readonly resourceClass: ResourceClass;
  readonly retryPolicy: RetryPolicy;
  idempotencyKey(payload: Payload): string;
  handle(context: TaskContext, payload: Payload): Promise<Result>;
  next(result: Result): readonly NewWorkItem[];
}

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export interface PipelineModule {
  readonly name: string;
  taskDefinitions(): readonly TaskDefinition<unknown, unknown>[];
  migrations(): readonly MigrationDefinition[];
  capabilities(): readonly string[];
}
