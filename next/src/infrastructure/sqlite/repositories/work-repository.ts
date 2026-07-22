import type {
  CancelWorkInput,
  ClaimNextInput,
  CreateRunInput,
  EnqueueWorkInput,
  FailWorkInput,
  RecoverExpiredLeaseInput,
  ReleaseRetryInput,
  RenewLeaseInput,
  RetryWorkInput,
  SucceedWorkInput,
  WorkAttemptRecord,
  WorkEventRecord,
  WorkRecord,
  WorkRepository,
  WorkStatus,
} from '../../../application/ports/work-repository.js';
import { AppError, isAppError, type JsonValue } from '../../../domain/errors.js';
import {
  attemptId,
  eventId,
  instant,
  runId,
  workId,
  type AttemptId,
  type EventId,
  type Instant,
  type RunId,
  type WorkId,
} from '../../../domain/ids.js';
import {
  WORK_STATUSES,
  createPendingWorkState,
  transitionWork,
  type WorkEvent,
  type WorkState,
} from '../../../domain/work.js';
import type { SqliteConnection } from '../connection.js';

interface WorkRow {
  work_id: string;
  run_id: string;
  task_kind: string;
  payload_version: number;
  subject_key: string;
  payload_json: string;
  status: string;
  priority: number;
  lease_owner: string | null;
  lease_until: string | null;
  attempt_count: number;
  next_attempt_at: string | null;
  result_ref: string | null;
  last_error_code: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

interface AttemptRow {
  attempt_id: string;
  work_id: string;
  worker_id: string;
  started_at: string;
  lease_until: string;
  finished_at: string | null;
  outcome: WorkAttemptRecord['outcome'];
  error_code: string | null;
  error_message: string | null;
  retryable: number | null;
}

interface EventRow {
  event_id: string;
  work_id: string;
  attempt_id: string | null;
  event_type: string;
  event_at: string;
  data_json: string;
}

type ProcessingEvent = Extract<
  WorkEvent,
  { type: 'renew-lease' | 'succeed' | 'retry' | 'fail' | 'cancel' }
>;

function repositoryError(code: string, message: string, cause?: unknown, retryable = false): never {
  throw new AppError({ code, message, retryable, cause });
}

function parseJson(value: string): JsonValue {
  return JSON.parse(value) as JsonValue;
}

function stringifyJson(value: JsonValue): string {
  return JSON.stringify(value);
}

function parseStatus(value: string): WorkStatus {
  if (!(WORK_STATUSES as readonly string[]).includes(value)) {
    repositoryError('WORK_REPOSITORY_CORRUPT', `未知 work status: ${value}`);
  }
  return value as WorkStatus;
}

export class SqliteWorkRepository implements WorkRepository {
  constructor(private readonly database: SqliteConnection) {}

  private writeTransaction<Result>(operation: () => Result): Result {
    try {
      return this.database.transaction(operation).immediate();
    } catch (cause) {
      if (isAppError(cause)) throw cause;
      const sqliteCode =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '';
      repositoryError(
        'WORK_REPOSITORY_WRITE_FAILED',
        'work repository 事务失败',
        cause,
        sqliteCode === 'SQLITE_BUSY',
      );
    }
  }

  createRun(input: CreateRunInput): void {
    this.writeTransaction(() => {
      this.database
        .prepare<
          [string, string, string, bigint | null, string, string, string, string]
        >(
          `INSERT INTO pipeline_runs (
             run_id, mode, status, config_snapshot_json, budget_micros,
             started_at, heartbeat_at, created_at, updated_at
           ) VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.runId,
          input.mode,
          stringifyJson(input.configSnapshot),
          input.budgetMicros,
          input.startedAt,
          input.startedAt,
          input.startedAt,
          input.startedAt,
        );
    });
  }

  enqueueWork(input: EnqueueWorkInput): { readonly created: boolean; readonly work: WorkRecord } {
    return this.writeTransaction(() => {
      const inserted = this.database
        .prepare<
          [string, string, string, number, string, string, number, string, string, string]
        >(
          `INSERT INTO work_items (
             work_id, run_id, task_kind, payload_version, subject_key, payload_json,
             status, priority, attempt_count, next_attempt_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?)
           ON CONFLICT(run_id, task_kind, subject_key) DO NOTHING`,
        )
        .run(
          input.workId,
          input.runId,
          input.taskKind,
          input.payloadVersion,
          input.subjectKey,
          stringifyJson(input.payload),
          input.priority,
          input.readyAt,
          input.createdAt,
          input.createdAt,
        );
      if (inserted.changes === 1) {
        this.insertEvent(input.eventId, input.workId, null, 'enqueued', input.createdAt, {
          taskKind: input.taskKind,
          subjectKey: input.subjectKey,
        });
      }
      const row = this.database
        .prepare<[string, string, string], WorkRow>(
          'SELECT * FROM work_items WHERE run_id = ? AND task_kind = ? AND subject_key = ?',
        )
        .get(input.runId, input.taskKind, input.subjectKey);
      if (!row) repositoryError('WORK_REPOSITORY_CORRUPT', 'enqueue 后找不到 work');
      return Object.freeze({ created: inserted.changes === 1, work: this.toRecord(row) });
    });
  }

  getWork(id: WorkId): WorkRecord | null {
    const row = this.database.prepare<[string], WorkRow>('SELECT * FROM work_items WHERE work_id = ?').get(id);
    return row ? this.toRecord(row) : null;
  }

  listReadyRetries(input: { readonly runId: RunId; readonly now: Instant }): readonly WorkRecord[] {
    return Object.freeze(
      this.database
        .prepare<[string, string], WorkRow>(
          `SELECT w.*
             FROM work_items w
             JOIN pipeline_runs r ON r.run_id = w.run_id
            WHERE w.run_id = ?
              AND r.status = 'running'
              AND w.status = 'retry_wait'
              AND w.next_attempt_at <= ?
            ORDER BY w.next_attempt_at, w.priority DESC, w.created_at, w.work_id`,
        )
        .all(input.runId, input.now)
        .map((row) => this.toRecord(row)),
    );
  }

  listExpiredLeases(input: { readonly runId: RunId; readonly now: Instant }): readonly WorkRecord[] {
    return Object.freeze(
      this.database
        .prepare<[string, string], WorkRow>(
          `SELECT w.*
             FROM work_items w
             JOIN pipeline_runs r ON r.run_id = w.run_id
            WHERE w.run_id = ?
              AND r.status = 'running'
              AND w.status = 'processing'
              AND w.lease_until <= ?
            ORDER BY w.lease_until, w.priority DESC, w.created_at, w.work_id`,
        )
        .all(input.runId, input.now)
        .map((row) => this.toRecord(row)),
    );
  }

  claimNext(input: ClaimNextInput): WorkRecord | null {
    return this.writeTransaction(() => {
      const baseQuery = `SELECT w.*
             FROM work_items w
             JOIN pipeline_runs r ON r.run_id = w.run_id
            WHERE w.run_id = ?
              AND r.status = 'running'
              AND w.status = 'pending'
              AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= ?)`;
      const blockedTaskKinds = input.blockedTaskKinds ?? [];
      const row = blockedTaskKinds.length === 0
        ? this.database
            .prepare<[string, string], WorkRow>(
              `${baseQuery}
            ORDER BY w.priority DESC, w.created_at, w.work_id
            LIMIT 1`,
            )
            .get(input.runId, input.now)
        : this.database
            .prepare<[string, string, ...string[]], WorkRow>(
              `${baseQuery}
              AND w.task_kind NOT IN (${blockedTaskKinds.map(() => '?').join(', ')})
            ORDER BY w.priority DESC, w.created_at, w.work_id
            LIMIT 1`,
            )
            .get(input.runId, input.now, ...blockedTaskKinds);
      if (!row) return null;
      const next = transitionWork(this.toState(row), {
        type: 'claim',
        owner: input.owner,
        attemptId: input.attemptId,
        now: input.now,
        leaseUntil: input.leaseUntil,
      });
      this.writeState(row.work_id, next, input.now);
      this.database
        .prepare<[string, string, string, string, string]>(
          `INSERT INTO work_attempts (
             attempt_id, work_id, worker_id, started_at, lease_until
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.attemptId, row.work_id, input.owner, input.now, input.leaseUntil);
      this.insertEvent(input.eventId, workId(row.work_id), input.attemptId, 'claim', input.now, {
        owner: input.owner,
        leaseUntil: input.leaseUntil,
      });
      return this.requireWork(workId(row.work_id));
    });
  }

  renewLease(input: RenewLeaseInput): WorkRecord {
    return this.applyProcessingEvent(
      input.workId,
      input.eventId,
      {
        type: 'renew-lease',
        owner: input.owner,
        now: input.now,
        leaseUntil: input.leaseUntil,
      },
      null,
    );
  }

  retryWork(input: RetryWorkInput): WorkRecord {
    return this.applyProcessingEvent(
      input.workId,
      input.eventId,
      {
        type: 'retry',
        owner: input.owner,
        now: input.now,
        nextAttemptAt: input.nextAttemptAt,
        errorCode: input.errorCode,
      },
      input.errorMessage,
    );
  }

  failWork(input: FailWorkInput): WorkRecord {
    return this.applyProcessingEvent(
      input.workId,
      input.eventId,
      { type: 'fail', owner: input.owner, now: input.now, errorCode: input.errorCode },
      input.errorMessage,
    );
  }

  cancelWork(input: CancelWorkInput): WorkRecord {
    return this.applyProcessingEvent(
      input.workId,
      input.eventId,
      { type: 'cancel', owner: input.owner, now: input.now, reason: input.reason },
      input.reason,
    );
  }

  succeedWork(input: SucceedWorkInput): WorkRecord {
    return this.applyProcessingEvent(
      input.workId,
      input.eventId,
      { type: 'succeed', owner: input.owner, now: input.now, resultRef: input.resultRef },
      null,
    );
  }

  releaseRetry(input: ReleaseRetryInput): WorkRecord {
    return this.writeTransaction(() => {
      const row = this.requireRow(input.workId);
      const next = transitionWork(this.toState(row), { type: 'release-retry', now: input.now });
      this.writeState(row.work_id, next, input.now);
      this.insertEvent(input.eventId, input.workId, null, 'release-retry', input.now, {});
      return this.requireWork(input.workId);
    });
  }

  recoverExpiredLease(input: RecoverExpiredLeaseInput): boolean {
    return this.writeTransaction(() => {
      const row = this.requireRow(input.workId);
      if (row.status !== 'processing' || !row.lease_until) return false;
      if (instant(row.lease_until) > input.now) return false;
      const state = this.toState(row);
      if (state.status !== 'processing') return false;
      const next = transitionWork(state, {
        type: 'recover-expired',
        now: input.now,
        nextAttemptAt: input.nextAttemptAt,
      });
      this.writeState(row.work_id, next, input.now);
      this.finishAttempt(state.attemptId, input.now, 'lease_expired', 'LEASE_EXPIRED', null, true);
      this.insertEvent(
        input.eventId,
        input.workId,
        state.attemptId,
        'recover-expired',
        input.now,
        { nextAttemptAt: input.nextAttemptAt },
      );
      return true;
    });
  }

  listAttempts(id: WorkId): readonly WorkAttemptRecord[] {
    return Object.freeze(
      this.database
        .prepare<[string], AttemptRow>(
          'SELECT * FROM work_attempts WHERE work_id = ? ORDER BY started_at, attempt_id',
        )
        .all(id)
        .map((row) =>
          Object.freeze({
            attemptId: attemptId(row.attempt_id),
            workId: workId(row.work_id),
            workerId: row.worker_id,
            startedAt: instant(row.started_at),
            leaseUntil: instant(row.lease_until),
            finishedAt: row.finished_at ? instant(row.finished_at) : null,
            outcome: row.outcome,
            errorCode: row.error_code,
            errorMessage: row.error_message,
            retryable: row.retryable === null ? null : row.retryable === 1,
          }),
        ),
    );
  }

  listEvents(id: WorkId): readonly WorkEventRecord[] {
    return Object.freeze(
      this.database
        .prepare<[string], EventRow>(
          'SELECT * FROM work_events WHERE work_id = ? ORDER BY event_at, event_id',
        )
        .all(id)
        .map((row) =>
          Object.freeze({
            eventId: eventId(row.event_id),
            workId: workId(row.work_id),
            attemptId: row.attempt_id ? attemptId(row.attempt_id) : null,
            eventType: row.event_type,
            eventAt: instant(row.event_at),
            data: parseJson(row.data_json),
          }),
        ),
    );
  }

  private applyProcessingEvent(
    id: WorkId,
    mutationEventId: EventId,
    event: ProcessingEvent,
    errorMessage: string | null,
  ): WorkRecord {
    return this.writeTransaction(() => {
      const row = this.requireRow(id);
      const state = this.toState(row);
      if (state.status !== 'processing') {
        transitionWork(state, event);
        repositoryError('WORK_REPOSITORY_CORRUPT', '无法到达的状态分支');
      }
      const next = transitionWork(state, event);
      this.writeState(row.work_id, next, event.now);
      if (event.type === 'renew-lease') {
        const renewed = this.database
          .prepare<[string, string]>(
            'UPDATE work_attempts SET lease_until = ? WHERE attempt_id = ? AND finished_at IS NULL',
          )
          .run(event.leaseUntil, state.attemptId);
        if (renewed.changes !== 1) {
          repositoryError('WORK_REPOSITORY_CORRUPT', '活动 attempt 续租失败');
        }
      } else {
        let outcome: Exclude<WorkAttemptRecord['outcome'], null>;
        let errorCode: string | null = null;
        let retryable: boolean | null = null;
        if (event.type === 'succeed') outcome = 'succeeded';
        else if (event.type === 'retry') {
          outcome = 'retry';
          errorCode = event.errorCode;
          retryable = true;
        } else if (event.type === 'fail') {
          outcome = 'failed';
          errorCode = event.errorCode;
          retryable = false;
        } else outcome = 'cancelled';
        this.finishAttempt(
          state.attemptId,
          event.now,
          outcome,
          errorCode,
          errorMessage,
          retryable,
        );
      }
      this.insertEvent(
        mutationEventId,
        id,
        state.attemptId,
        event.type,
        event.now,
        this.eventData(event),
      );
      return this.requireWork(id);
    });
  }

  private eventData(event: ProcessingEvent): JsonValue {
    switch (event.type) {
      case 'renew-lease':
        return { owner: event.owner, leaseUntil: event.leaseUntil };
      case 'succeed':
        return { owner: event.owner, resultRef: event.resultRef };
      case 'retry':
        return {
          owner: event.owner,
          errorCode: event.errorCode,
          nextAttemptAt: event.nextAttemptAt,
        };
      case 'fail':
        return { owner: event.owner, errorCode: event.errorCode };
      case 'cancel':
        return { owner: event.owner, reason: event.reason };
    }
  }

  private finishAttempt(
    id: AttemptId,
    finishedAt: Instant,
    outcome: Exclude<WorkAttemptRecord['outcome'], null>,
    errorCode: string | null,
    errorMessage: string | null,
    retryable: boolean | null,
  ): void {
    const updated = this.database
      .prepare<[string, string, string | null, string | null, number | null, string]>(
        `UPDATE work_attempts
            SET finished_at = ?, outcome = ?, error_code = ?, error_message = ?, retryable = ?
          WHERE attempt_id = ? AND finished_at IS NULL`,
      )
      .run(finishedAt, outcome, errorCode, errorMessage, retryable === null ? null : +retryable, id);
    if (updated.changes !== 1) {
      repositoryError('WORK_REPOSITORY_CORRUPT', '活动 attempt 关闭失败');
    }
  }

  private writeState(id: string, state: WorkState, updatedAt: Instant): void {
    let leaseOwner: string | null = null;
    let leaseUntil: string | null = null;
    let nextAttemptAt: string | null = null;
    let resultRef: string | null = null;
    let lastErrorCode: string | null = null;
    let finishedAt: string | null = null;
    if (state.status === 'pending') nextAttemptAt = state.readyAt;
    if (state.status === 'processing') {
      leaseOwner = state.leaseOwner;
      leaseUntil = state.leaseUntil;
    }
    if (state.status === 'retry_wait') {
      nextAttemptAt = state.nextAttemptAt;
      lastErrorCode = state.errorCode;
    }
    if (state.status === 'succeeded') {
      resultRef = state.resultRef;
      finishedAt = state.finishedAt;
    }
    if (state.status === 'failed') {
      lastErrorCode = state.errorCode;
      finishedAt = state.finishedAt;
    }
    if (state.status === 'cancelled') finishedAt = state.finishedAt;
    const updated = this.database
      .prepare<
        [
          string,
          string | null,
          string | null,
          number,
          string | null,
          string | null,
          string | null,
          string,
          string | null,
          string,
        ]
      >(
        `UPDATE work_items
            SET status = ?, lease_owner = ?, lease_until = ?, attempt_count = ?,
                next_attempt_at = ?, result_ref = ?, last_error_code = ?,
                updated_at = ?, finished_at = ?
          WHERE work_id = ?`,
      )
      .run(
        state.status,
        leaseOwner,
        leaseUntil,
        state.attemptCount,
        nextAttemptAt,
        resultRef,
        lastErrorCode,
        updatedAt,
        finishedAt,
        id,
      );
    if (updated.changes !== 1) repositoryError('WORK_REPOSITORY_CORRUPT', 'work 状态更新失败');
  }

  private insertEvent(
    id: EventId,
    work: WorkId,
    attempt: AttemptId | null,
    type: string,
    at: Instant,
    data: JsonValue,
  ): void {
    this.database
      .prepare<[string, string, string | null, string, string, string]>(
        `INSERT INTO work_events (
           event_id, work_id, attempt_id, event_type, event_at, data_json
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, work, attempt, type, at, stringifyJson(data));
  }

  private requireRow(id: WorkId): WorkRow {
    const row = this.database.prepare<[string], WorkRow>('SELECT * FROM work_items WHERE work_id = ?').get(id);
    if (!row) repositoryError('WORK_NOT_FOUND', `work 不存在: ${id}`);
    return row;
  }

  private requireWork(id: WorkId): WorkRecord {
    const record = this.getWork(id);
    if (!record) repositoryError('WORK_NOT_FOUND', `work 不存在: ${id}`);
    return record;
  }

  private currentAttempt(id: string): AttemptRow | undefined {
    return this.database
      .prepare<[string], AttemptRow>(
        'SELECT * FROM work_attempts WHERE work_id = ? AND finished_at IS NULL',
      )
      .get(id);
  }

  private toRecord(row: WorkRow): WorkRecord {
    const currentAttempt = this.currentAttempt(row.work_id);
    return Object.freeze({
      workId: workId(row.work_id),
      runId: runId(row.run_id),
      taskKind: row.task_kind,
      payloadVersion: row.payload_version,
      subjectKey: row.subject_key,
      payload: parseJson(row.payload_json),
      status: parseStatus(row.status),
      priority: row.priority,
      leaseOwner: row.lease_owner,
      leaseUntil: row.lease_until ? instant(row.lease_until) : null,
      currentAttemptId: currentAttempt ? attemptId(currentAttempt.attempt_id) : null,
      attemptCount: row.attempt_count,
      nextAttemptAt: row.next_attempt_at ? instant(row.next_attempt_at) : null,
      resultRef: row.result_ref,
      lastErrorCode: row.last_error_code,
      createdAt: instant(row.created_at),
      updatedAt: instant(row.updated_at),
      finishedAt: row.finished_at ? instant(row.finished_at) : null,
    });
  }

  private toState(row: WorkRow): WorkState {
    const status = parseStatus(row.status);
    switch (status) {
      case 'pending':
        return createPendingWorkState({
          readyAt: instant(row.next_attempt_at ?? row.created_at),
          attemptCount: row.attempt_count,
        });
      case 'processing': {
        const currentAttempt = this.currentAttempt(row.work_id);
        if (!currentAttempt || !row.lease_owner || !row.lease_until) {
          repositoryError('WORK_REPOSITORY_CORRUPT', 'processing work 缺少活动 attempt 或 lease');
        }
        return Object.freeze({
          status,
          attemptCount: row.attempt_count,
          attemptId: attemptId(currentAttempt.attempt_id),
          leaseOwner: row.lease_owner,
          leaseUntil: instant(row.lease_until),
          startedAt: instant(currentAttempt.started_at),
        });
      }
      case 'retry_wait':
        if (!row.next_attempt_at || !row.last_error_code) {
          repositoryError('WORK_REPOSITORY_CORRUPT', 'retry_wait work 缺少重试字段');
        }
        return Object.freeze({
          status,
          attemptCount: row.attempt_count,
          nextAttemptAt: instant(row.next_attempt_at),
          errorCode: row.last_error_code,
        });
      case 'succeeded':
        if (!row.finished_at) repositoryError('WORK_REPOSITORY_CORRUPT', 'succeeded work 缺少时间');
        return Object.freeze({
          status,
          attemptCount: row.attempt_count,
          finishedAt: instant(row.finished_at),
          resultRef: row.result_ref,
        });
      case 'failed':
        if (!row.finished_at || !row.last_error_code) {
          repositoryError('WORK_REPOSITORY_CORRUPT', 'failed work 缺少终态字段');
        }
        return Object.freeze({
          status,
          attemptCount: row.attempt_count,
          finishedAt: instant(row.finished_at),
          errorCode: row.last_error_code,
        });
      case 'cancelled':
        if (!row.finished_at) repositoryError('WORK_REPOSITORY_CORRUPT', 'cancelled work 缺少时间');
        return Object.freeze({
          status,
          attemptCount: row.attempt_count,
          finishedAt: instant(row.finished_at),
          reason: 'cancelled',
        });
    }
  }
}
