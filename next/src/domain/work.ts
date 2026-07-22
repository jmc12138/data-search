import { z } from 'zod';
import { AppError, type JsonValue } from './errors.js';
import { compareInstants, type AttemptId, type Instant } from './ids.js';

export const WORK_STATUSES = [
  'pending',
  'processing',
  'retry_wait',
  'succeeded',
  'failed',
  'cancelled',
] as const;

interface WorkStateBase {
  readonly attemptCount: number;
}

export interface PendingWorkState extends WorkStateBase {
  readonly status: 'pending';
  readonly readyAt: Instant;
}

export interface ProcessingWorkState extends WorkStateBase {
  readonly status: 'processing';
  readonly attemptId: AttemptId;
  readonly leaseOwner: string;
  readonly leaseUntil: Instant;
  readonly startedAt: Instant;
}

export interface RetryWaitWorkState extends WorkStateBase {
  readonly status: 'retry_wait';
  readonly nextAttemptAt: Instant;
  readonly errorCode: string;
}

export interface SucceededWorkState extends WorkStateBase {
  readonly status: 'succeeded';
  readonly finishedAt: Instant;
  readonly resultRef: string | null;
}

export interface FailedWorkState extends WorkStateBase {
  readonly status: 'failed';
  readonly finishedAt: Instant;
  readonly errorCode: string;
}

export interface CancelledWorkState extends WorkStateBase {
  readonly status: 'cancelled';
  readonly finishedAt: Instant;
  readonly reason: string;
}

export type WorkState =
  | PendingWorkState
  | ProcessingWorkState
  | RetryWaitWorkState
  | SucceededWorkState
  | FailedWorkState
  | CancelledWorkState;

export type WorkEvent =
  | {
      readonly type: 'claim';
      readonly owner: string;
      readonly attemptId: AttemptId;
      readonly now: Instant;
      readonly leaseUntil: Instant;
    }
  | {
      readonly type: 'succeed';
      readonly owner: string;
      readonly now: Instant;
      readonly resultRef: string | null;
    }
  | {
      readonly type: 'renew-lease';
      readonly owner: string;
      readonly now: Instant;
      readonly leaseUntil: Instant;
    }
  | {
      readonly type: 'retry';
      readonly owner: string;
      readonly now: Instant;
      readonly nextAttemptAt: Instant;
      readonly errorCode: string;
    }
  | {
      readonly type: 'fail';
      readonly owner: string;
      readonly now: Instant;
      readonly errorCode: string;
    }
  | {
      readonly type: 'cancel';
      readonly owner: string;
      readonly now: Instant;
      readonly reason: string;
    }
  | {
      readonly type: 'recover-expired';
      readonly now: Instant;
      readonly nextAttemptAt: Instant;
    }
  | {
      readonly type: 'release-retry';
      readonly now: Instant;
    };

function transitionError(code: string, message: string, state: WorkState, event: WorkEvent): never {
  throw new AppError({
    code,
    message,
    retryable: false,
    details: { status: state.status, event: event.type },
  });
}

function requireProcessing(state: WorkState, event: WorkEvent): ProcessingWorkState {
  if (state.status !== 'processing') {
    transitionError(
      'WORK_INVALID_TRANSITION',
      `${state.status} 不能执行 ${event.type}`,
      state,
      event,
    );
  }
  return state;
}

function requireNonBlank(
  value: string,
  field: string,
  state: WorkState,
  event: WorkEvent,
): void {
  if (!value.trim()) {
    transitionError('WORK_INVALID_VALUE', `${field} 不能为空`, state, event);
  }
}

function requireActiveOwner(
  state: ProcessingWorkState,
  event: Extract<WorkEvent, { owner: string }>,
): void {
  requireNonBlank(event.owner, 'owner', state, event);
  if (event.owner !== state.leaseOwner) {
    transitionError(
      'WORK_LEASE_OWNER_MISMATCH',
      `lease owner 不匹配: ${event.owner}`,
      state,
      event,
    );
  }
  if (compareInstants(event.now, state.leaseUntil) >= 0) {
    transitionError('WORK_LEASE_EXPIRED', 'lease 已过期', state, event);
  }
}

function freezeState<State extends WorkState>(state: State): State {
  return Object.freeze(state);
}

export function createPendingWorkState(input: {
  readyAt: Instant;
  attemptCount?: number;
}): PendingWorkState {
  const attemptCount = input.attemptCount ?? 0;
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 0) {
    throw new AppError({
      code: 'WORK_INVALID_VALUE',
      message: 'attemptCount 必须是非负安全整数',
      retryable: false,
    });
  }
  return freezeState({ status: 'pending', attemptCount, readyAt: input.readyAt });
}

export function transitionWork(state: WorkState, event: WorkEvent): WorkState {
  switch (event.type) {
    case 'claim': {
      if (state.status !== 'pending') {
        transitionError(
          'WORK_INVALID_TRANSITION',
          `${state.status} 不能执行 claim`,
          state,
          event,
        );
      }
      requireNonBlank(event.owner, 'owner', state, event);
      if (compareInstants(event.now, state.readyAt) < 0) {
        transitionError('WORK_NOT_READY', '任务尚未到可领取时间', state, event);
      }
      if (compareInstants(event.leaseUntil, event.now) <= 0) {
        transitionError('WORK_LEASE_INVALID', 'leaseUntil 必须晚于 now', state, event);
      }
      if (state.attemptCount >= Number.MAX_SAFE_INTEGER) {
        transitionError('WORK_ATTEMPT_OVERFLOW', 'attemptCount 已达上限', state, event);
      }
      return freezeState({
        status: 'processing',
        attemptCount: state.attemptCount + 1,
        attemptId: event.attemptId,
        leaseOwner: event.owner,
        leaseUntil: event.leaseUntil,
        startedAt: event.now,
      });
    }
    case 'succeed': {
      const processing = requireProcessing(state, event);
      requireActiveOwner(processing, event);
      if (event.resultRef !== null) requireNonBlank(event.resultRef, 'resultRef', state, event);
      return freezeState({
        status: 'succeeded',
        attemptCount: processing.attemptCount,
        finishedAt: event.now,
        resultRef: event.resultRef,
      });
    }
    case 'renew-lease': {
      const processing = requireProcessing(state, event);
      requireActiveOwner(processing, event);
      if (compareInstants(event.leaseUntil, processing.leaseUntil) <= 0) {
        transitionError(
          'WORK_LEASE_NOT_EXTENDED',
          '新 leaseUntil 必须晚于当前 leaseUntil',
          state,
          event,
        );
      }
      return freezeState({
        ...processing,
        leaseUntil: event.leaseUntil,
      });
    }
    case 'retry': {
      const processing = requireProcessing(state, event);
      requireActiveOwner(processing, event);
      requireNonBlank(event.errorCode, 'errorCode', state, event);
      if (compareInstants(event.nextAttemptAt, event.now) <= 0) {
        transitionError('WORK_RETRY_TIME_INVALID', 'nextAttemptAt 必须晚于 now', state, event);
      }
      return freezeState({
        status: 'retry_wait',
        attemptCount: processing.attemptCount,
        nextAttemptAt: event.nextAttemptAt,
        errorCode: event.errorCode,
      });
    }
    case 'fail': {
      const processing = requireProcessing(state, event);
      requireActiveOwner(processing, event);
      requireNonBlank(event.errorCode, 'errorCode', state, event);
      return freezeState({
        status: 'failed',
        attemptCount: processing.attemptCount,
        finishedAt: event.now,
        errorCode: event.errorCode,
      });
    }
    case 'cancel': {
      const processing = requireProcessing(state, event);
      requireActiveOwner(processing, event);
      requireNonBlank(event.reason, 'reason', state, event);
      return freezeState({
        status: 'cancelled',
        attemptCount: processing.attemptCount,
        finishedAt: event.now,
        reason: event.reason,
      });
    }
    case 'recover-expired': {
      const processing = requireProcessing(state, event);
      if (compareInstants(event.now, processing.leaseUntil) < 0) {
        transitionError('WORK_LEASE_ACTIVE', '活动 lease 不能恢复', state, event);
      }
      if (compareInstants(event.nextAttemptAt, event.now) <= 0) {
        transitionError('WORK_RETRY_TIME_INVALID', 'nextAttemptAt 必须晚于 now', state, event);
      }
      return freezeState({
        status: 'retry_wait',
        attemptCount: processing.attemptCount,
        nextAttemptAt: event.nextAttemptAt,
        errorCode: 'LEASE_EXPIRED',
      });
    }
    case 'release-retry': {
      if (state.status !== 'retry_wait') {
        transitionError(
          'WORK_INVALID_TRANSITION',
          `${state.status} 不能执行 release-retry`,
          state,
          event,
        );
      }
      if (compareInstants(event.now, state.nextAttemptAt) < 0) {
        transitionError('WORK_NOT_READY', '重试时间尚未到达', state, event);
      }
      return createPendingWorkState({
        readyAt: state.nextAttemptAt,
        attemptCount: state.attemptCount,
      });
    }
  }
}

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
);
const nonBlankString = z.string().min(1).regex(/\S/);

export const taskPayloadEnvelopeSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskKind: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/),
    payloadVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    subjectKey: nonBlankString.max(4096),
    payload: jsonValueSchema,
  })
  .strict();

export type TaskPayloadEnvelope = z.output<typeof taskPayloadEnvelopeSchema>;
