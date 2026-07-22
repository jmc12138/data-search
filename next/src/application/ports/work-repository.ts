import type { JsonValue } from '../../domain/errors.js';
import type { AttemptId, EventId, Instant, RunId, WorkId } from '../../domain/ids.js';
import type { WorkState } from '../../domain/work.js';

export type WorkStatus = WorkState['status'];

export interface CreateRunInput {
  readonly runId: RunId;
  readonly mode: string;
  readonly configSnapshot: JsonValue;
  readonly budgetMicros: bigint | null;
  readonly startedAt: Instant;
}

export interface EnqueueWorkInput {
  readonly workId: WorkId;
  readonly runId: RunId;
  readonly taskKind: string;
  readonly payloadVersion: number;
  readonly subjectKey: string;
  readonly payload: JsonValue;
  readonly priority: number;
  readonly readyAt: Instant;
  readonly createdAt: Instant;
  readonly eventId: EventId;
}

export interface WorkRecord {
  readonly workId: WorkId;
  readonly runId: RunId;
  readonly taskKind: string;
  readonly payloadVersion: number;
  readonly subjectKey: string;
  readonly payload: JsonValue;
  readonly status: WorkStatus;
  readonly priority: number;
  readonly leaseOwner: string | null;
  readonly leaseUntil: Instant | null;
  readonly currentAttemptId: AttemptId | null;
  readonly attemptCount: number;
  readonly nextAttemptAt: Instant | null;
  readonly resultRef: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly finishedAt: Instant | null;
}

export interface WorkAttemptRecord {
  readonly attemptId: AttemptId;
  readonly workId: WorkId;
  readonly workerId: string;
  readonly startedAt: Instant;
  readonly leaseUntil: Instant;
  readonly finishedAt: Instant | null;
  readonly outcome: 'succeeded' | 'retry' | 'failed' | 'cancelled' | 'lease_expired' | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly retryable: boolean | null;
}

export interface WorkEventRecord {
  readonly eventId: EventId;
  readonly workId: WorkId;
  readonly attemptId: AttemptId | null;
  readonly eventType: string;
  readonly eventAt: Instant;
  readonly data: JsonValue;
}

export interface ClaimNextInput {
  readonly runId: RunId;
  readonly owner: string;
  readonly attemptId: AttemptId;
  readonly eventId: EventId;
  readonly now: Instant;
  readonly leaseUntil: Instant;
  readonly blockedTaskKinds?: readonly string[];
}

interface OwnedMutationInput {
  readonly workId: WorkId;
  readonly owner: string;
  readonly eventId: EventId;
  readonly now: Instant;
}

export interface RenewLeaseInput extends OwnedMutationInput {
  readonly leaseUntil: Instant;
}

export interface RetryWorkInput extends OwnedMutationInput {
  readonly nextAttemptAt: Instant;
  readonly errorCode: string;
  readonly errorMessage: string;
}

export interface FailWorkInput extends OwnedMutationInput {
  readonly errorCode: string;
  readonly errorMessage: string;
}

export interface CancelWorkInput extends OwnedMutationInput {
  readonly reason: string;
}

export interface SucceedWorkInput extends OwnedMutationInput {
  readonly resultRef: string | null;
}

export interface ReleaseRetryInput {
  readonly workId: WorkId;
  readonly eventId: EventId;
  readonly now: Instant;
}

export interface RecoverExpiredLeaseInput extends ReleaseRetryInput {
  readonly nextAttemptAt: Instant;
}

export interface WorkRepository {
  createRun(input: CreateRunInput): void;
  enqueueWork(input: EnqueueWorkInput): { readonly created: boolean; readonly work: WorkRecord };
  getWork(workId: WorkId): WorkRecord | null;
  listReadyRetries(input: { readonly runId: RunId; readonly now: Instant }): readonly WorkRecord[];
  listExpiredLeases(input: { readonly runId: RunId; readonly now: Instant }): readonly WorkRecord[];
  claimNext(input: ClaimNextInput): WorkRecord | null;
  renewLease(input: RenewLeaseInput): WorkRecord;
  retryWork(input: RetryWorkInput): WorkRecord;
  failWork(input: FailWorkInput): WorkRecord;
  cancelWork(input: CancelWorkInput): WorkRecord;
  succeedWork(input: SucceedWorkInput): WorkRecord;
  releaseRetry(input: ReleaseRetryInput): WorkRecord;
  recoverExpiredLease(input: RecoverExpiredLeaseInput): boolean;
  listAttempts(workId: WorkId): readonly WorkAttemptRecord[];
  listEvents(workId: WorkId): readonly WorkEventRecord[];
}
