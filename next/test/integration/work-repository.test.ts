import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { attemptId, eventId, instant, runId, workId } from '../../src/domain/ids.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteWorkRepository } from '../../src/infrastructure/sqlite/repositories/work-repository.js';

const RUN_ID = runId('run_01J00000000000000000000000');
const WORK_1 = workId('work_01J00000000000000000000000');
const WORK_2 = workId('work_01J00000000000000000000001');
const WORK_3 = workId('work_01J00000000000000000000002');
const ATTEMPT_1 = attemptId('attempt_01J00000000000000000000000');
const ATTEMPT_2 = attemptId('attempt_01J00000000000000000000001');
const ATTEMPT_3 = attemptId('attempt_01J00000000000000000000002');
const EVENT_0 = eventId('event_01J00000000000000000000000');
const EVENT_1 = eventId('event_01J00000000000000000000001');
const EVENT_2 = eventId('event_01J00000000000000000000002');
const EVENT_3 = eventId('event_01J00000000000000000000003');
const EVENT_4 = eventId('event_01J00000000000000000000004');
const EVENT_5 = eventId('event_01J00000000000000000000005');
const EVENT_6 = eventId('event_01J00000000000000000000006');
const EVENT_7 = eventId('event_01J00000000000000000000007');
const EVENT_8 = eventId('event_01J00000000000000000000008');
const EVENT_9 = eventId('event_01J00000000000000000000009');
const T0 = instant('2026-07-23T00:00:00.000Z');
const T1 = instant('2026-07-23T00:00:01.000Z');
const T2 = instant('2026-07-23T00:00:02.000Z');
const T5 = instant('2026-07-23T00:00:05.000Z');
const T10 = instant('2026-07-23T00:00:10.000Z');

const temporaryDirectories: string[] = [];
const openConnections: SqliteConnection[] = [];

function createDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-work-'));
  temporaryDirectories.push(directory);
  return join(directory, 'next.db');
}

function openRepository(filename: string): SqliteWorkRepository {
  const database = openSqliteConnection({ filename, mode: 'read-write' });
  openConnections.push(database);
  migrateDatabase(database);
  return new SqliteWorkRepository(database);
}

afterEach(() => {
  for (const connection of openConnections.splice(0)) {
    if (connection.open) connection.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function seedRun(repository: SqliteWorkRepository): void {
  repository.createRun({
    runId: RUN_ID,
    mode: 'test',
    configSnapshot: {},
    budgetMicros: null,
    startedAt: T0,
  });
}

function enqueue(
  repository: SqliteWorkRepository,
  input: { id?: typeof WORK_1; subject?: string; event?: typeof EVENT_0 } = {},
): void {
  repository.enqueueWork({
    workId: input.id ?? WORK_1,
    runId: RUN_ID,
    taskKind: 'test.echo',
    payloadVersion: 1,
    subjectKey: input.subject ?? 'subject:one',
    payload: { value: input.subject ?? 'one' },
    priority: 10,
    readyAt: T0,
    createdAt: T0,
    eventId: input.event ?? EVENT_0,
  });
}

function expectAppError(action: () => unknown, code: string): AppError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code });
    return error as AppError;
  }
  throw new Error(`预期抛出 ${code}`);
}

describe('SqliteWorkRepository', () => {
  it('两个连接不能领取同一任务', () => {
    const filename = createDatabasePath();
    const first = openRepository(filename);
    seedRun(first);
    enqueue(first);
    const second = openRepository(filename);

    const claimed = first.claimNext({
      runId: RUN_ID,
      owner: 'worker-a',
      attemptId: ATTEMPT_1,
      eventId: EVENT_1,
      now: T0,
      leaseUntil: T5,
    });
    const duplicate = second.claimNext({
      runId: RUN_ID,
      owner: 'worker-b',
      attemptId: ATTEMPT_2,
      eventId: EVENT_2,
      now: T0,
      leaseUntil: T5,
    });

    expect(claimed).toMatchObject({
      workId: WORK_1,
      status: 'processing',
      leaseOwner: 'worker-a',
      currentAttemptId: ATTEMPT_1,
      attemptCount: 1,
    });
    expect(duplicate).toBeNull();
    expect(second.listAttempts(WORK_1)).toHaveLength(1);
  });

  it('owner 校验、续租和 retry_wait 全部与 attempt 同事务更新', () => {
    const repository = openRepository(createDatabasePath());
    seedRun(repository);
    enqueue(repository);
    repository.claimNext({
      runId: RUN_ID,
      owner: 'worker-a',
      attemptId: ATTEMPT_1,
      eventId: EVENT_1,
      now: T0,
      leaseUntil: T5,
    });

    expectAppError(
      () =>
        repository.renewLease({
          workId: WORK_1,
          owner: 'worker-b',
          eventId: EVENT_2,
          now: T1,
          leaseUntil: T10,
        }),
      'WORK_LEASE_OWNER_MISMATCH',
    );
    const renewed = repository.renewLease({
      workId: WORK_1,
      owner: 'worker-a',
      eventId: EVENT_3,
      now: T1,
      leaseUntil: T10,
    });
    expect(renewed.leaseUntil).toBe(T10);
    expect(repository.listAttempts(WORK_1)[0]?.leaseUntil).toBe(T10);

    const retrying = repository.retryWork({
      workId: WORK_1,
      owner: 'worker-a',
      eventId: EVENT_4,
      now: T2,
      nextAttemptAt: T5,
      errorCode: 'PROVIDER_TIMEOUT',
      errorMessage: 'fixture timeout',
    });
    expect(retrying).toMatchObject({ status: 'retry_wait', nextAttemptAt: T5 });
    expect(repository.listAttempts(WORK_1)[0]).toMatchObject({
      outcome: 'retry',
      finishedAt: T2,
      errorCode: 'PROVIDER_TIMEOUT',
    });
    expectAppError(
      () => repository.releaseRetry({ workId: WORK_1, eventId: EVENT_5, now: T1 }),
      'WORK_NOT_READY',
    );

    repository.releaseRetry({ workId: WORK_1, eventId: EVENT_5, now: T5 });
    const secondAttempt = repository.claimNext({
      runId: RUN_ID,
      owner: 'worker-b',
      attemptId: ATTEMPT_2,
      eventId: EVENT_6,
      now: T5,
      leaseUntil: T10,
    });
    expect(secondAttempt).toMatchObject({
      status: 'processing',
      currentAttemptId: ATTEMPT_2,
      attemptCount: 2,
    });
  });

  it('succeeded、failed 和 cancelled 都关闭当前 attempt 并成为 terminal state', () => {
    const repository = openRepository(createDatabasePath());
    seedRun(repository);
    enqueue(repository, { id: WORK_1, subject: 'one', event: EVENT_0 });
    enqueue(repository, { id: WORK_2, subject: 'two', event: EVENT_1 });
    enqueue(repository, { id: WORK_3, subject: 'three', event: EVENT_2 });

    repository.claimNext({
      runId: RUN_ID,
      owner: 'worker-a',
      attemptId: ATTEMPT_1,
      eventId: EVENT_3,
      now: T0,
      leaseUntil: T5,
    });
    repository.succeedWork({
      workId: WORK_1,
      owner: 'worker-a',
      eventId: EVENT_4,
      now: T1,
      resultRef: 'result:one',
    });

    repository.claimNext({
      runId: RUN_ID,
      owner: 'worker-a',
      attemptId: ATTEMPT_2,
      eventId: EVENT_5,
      now: T0,
      leaseUntil: T5,
    });
    repository.failWork({
      workId: WORK_2,
      owner: 'worker-a',
      eventId: EVENT_6,
      now: T1,
      errorCode: 'TERMINAL',
      errorMessage: 'fixture failed',
    });

    repository.claimNext({
      runId: RUN_ID,
      owner: 'worker-a',
      attemptId: ATTEMPT_3,
      eventId: EVENT_7,
      now: T0,
      leaseUntil: T5,
    });
    repository.cancelWork({
      workId: WORK_3,
      owner: 'worker-a',
      eventId: EVENT_8,
      now: T1,
      reason: 'run stopped',
    });

    expect(repository.getWork(WORK_1)).toMatchObject({ status: 'succeeded' });
    expect(repository.getWork(WORK_2)).toMatchObject({ status: 'failed' });
    expect(repository.getWork(WORK_3)).toMatchObject({ status: 'cancelled' });
    expect(repository.listAttempts(WORK_1)[0]).toMatchObject({
      outcome: 'succeeded',
      retryable: null,
    });
    expect(repository.listAttempts(WORK_2)[0]).toMatchObject({
      outcome: 'failed',
      retryable: false,
    });
    expect(repository.listAttempts(WORK_3)[0]).toMatchObject({
      outcome: 'cancelled',
      retryable: null,
    });
  });

  it('过期 lease 只恢复一次并记录 lease_expired attempt', () => {
    const repository = openRepository(createDatabasePath());
    seedRun(repository);
    enqueue(repository);
    repository.claimNext({
      runId: RUN_ID,
      owner: 'worker-a',
      attemptId: ATTEMPT_1,
      eventId: EVENT_1,
      now: T0,
      leaseUntil: T5,
    });

    expect(
      repository.recoverExpiredLease({
        workId: WORK_1,
        eventId: EVENT_2,
        now: T2,
        nextAttemptAt: T10,
      }),
    ).toBe(false);
    expect(
      repository.recoverExpiredLease({
        workId: WORK_1,
        eventId: EVENT_2,
        now: T5,
        nextAttemptAt: T10,
      }),
    ).toBe(true);
    expect(
      repository.recoverExpiredLease({
        workId: WORK_1,
        eventId: EVENT_3,
        now: T5,
        nextAttemptAt: T10,
      }),
    ).toBe(false);
    expect(repository.getWork(WORK_1)).toMatchObject({
      status: 'retry_wait',
      nextAttemptAt: T10,
    });
    expect(repository.listAttempts(WORK_1)[0]?.outcome).toBe('lease_expired');
  });

  it('事件写入失败会回滚 claim，不留下孤立 attempt', () => {
    const repository = openRepository(createDatabasePath());
    seedRun(repository);
    enqueue(repository, { event: EVENT_0 });

    expectAppError(
      () =>
        repository.claimNext({
          runId: RUN_ID,
          owner: 'worker-a',
          attemptId: ATTEMPT_1,
          eventId: EVENT_0,
          now: T0,
          leaseUntil: T5,
        }),
      'WORK_REPOSITORY_WRITE_FAILED',
    );
    expect(repository.getWork(WORK_1)).toMatchObject({
      status: 'pending',
      attemptCount: 0,
    });
    expect(repository.listAttempts(WORK_1)).toEqual([]);
    expect(repository.listEvents(WORK_1)).toHaveLength(1);

    expect(
      repository.claimNext({
        runId: RUN_ID,
        owner: 'worker-a',
        attemptId: ATTEMPT_1,
        eventId: EVENT_9,
        now: T0,
        leaseUntil: T5,
      }),
    ).toMatchObject({ status: 'processing' });
  });
});
