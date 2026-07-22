import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { attemptId, eventId, instant, runId, workId } from '../../src/domain/ids.js';
import type { EnqueueWorkInput } from '../../src/application/ports/work-repository.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/sqlite/unit-of-work.js';
import { SqliteWorkRepository } from '../../src/infrastructure/sqlite/repositories/work-repository.js';
import type { CompletionFailurePoint } from '../../src/application/ports/unit-of-work.js';

const RUN_ID = runId('run_01J00000000000000000000000');
const PARENT_WORK = workId('work_01J00000000000000000000000');
const CHILD_WORK_1 = workId('work_01J00000000000000000000001');
const CHILD_WORK_2 = workId('work_01J00000000000000000000002');
const ATTEMPT_ID = attemptId('attempt_01J00000000000000000000000');
const ENQUEUE_EVENT = eventId('event_01J00000000000000000000000');
const CLAIM_EVENT = eventId('event_01J00000000000000000000001');
const COMPLETE_EVENT = eventId('event_01J00000000000000000000002');
const CHILD_EVENT_1 = eventId('event_01J00000000000000000000003');
const CHILD_EVENT_2 = eventId('event_01J00000000000000000000004');
const T0 = instant('2026-07-23T00:00:00.000Z');
const T1 = instant('2026-07-23T00:00:01.000Z');
const T5 = instant('2026-07-23T00:00:05.000Z');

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
  repository: SqliteWorkRepository;
  downstream: readonly EnqueueWorkInput[];
} {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-completion-'));
  temporaryDirectories.push(directory);
  const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
  openConnections.push(database);
  migrateDatabase(database);
  const repository = new SqliteWorkRepository(database);
  repository.createRun({
    runId: RUN_ID,
    mode: 'test',
    configSnapshot: {},
    budgetMicros: null,
    startedAt: T0,
  });
  repository.enqueueWork({
    workId: PARENT_WORK,
    runId: RUN_ID,
    taskKind: 'test.parent',
    payloadVersion: 1,
    subjectKey: 'parent:one',
    payload: {},
    priority: 10,
    readyAt: T0,
    createdAt: T0,
    eventId: ENQUEUE_EVENT,
  });
  repository.claimNext({
    runId: RUN_ID,
    owner: 'worker-a',
    attemptId: ATTEMPT_ID,
    eventId: CLAIM_EVENT,
    now: T0,
    leaseUntil: T5,
  });

  return {
    database,
    repository,
    downstream: [
      {
        workId: CHILD_WORK_1,
        runId: RUN_ID,
        taskKind: 'test.child',
        payloadVersion: 1,
        subjectKey: 'child:one',
        payload: { index: 1 },
        priority: 5,
        readyAt: T1,
        createdAt: T1,
        eventId: CHILD_EVENT_1,
      },
      {
        workId: CHILD_WORK_2,
        runId: RUN_ID,
        taskKind: 'test.child',
        payloadVersion: 1,
        subjectKey: 'child:two',
        payload: { index: 2 },
        priority: 5,
        readyAt: T1,
        createdAt: T1,
        eventId: CHILD_EVENT_2,
      },
    ],
  };
}

function completionInput(downstream: readonly EnqueueWorkInput[]) {
  return {
    workId: PARENT_WORK,
    owner: 'worker-a',
    eventId: COMPLETE_EVENT,
    now: T1,
    result: {
      resultRef: 'result:parent:one',
      resultKind: 'test.parent-result',
      value: { ok: true },
    },
    downstream,
  } as const;
}

function resultCount(database: SqliteConnection): number {
  return (
    database.prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM task_results').get()
      ?.count ?? -1
  );
}

describe('SqliteUnitOfWork.completeTask', () => {
  it('结果、父任务完成和下游任务在同一事务提交', () => {
    const { database, repository, downstream } = setup();
    const unitOfWork = new SqliteUnitOfWork(database);

    const completed = unitOfWork.completeTask(completionInput(downstream));

    expect(completed.work).toMatchObject({
      workId: PARENT_WORK,
      status: 'succeeded',
      resultRef: 'result:parent:one',
    });
    expect(completed.downstream.map((entry) => entry.work.workId)).toEqual([
      CHILD_WORK_1,
      CHILD_WORK_2,
    ]);
    expect(resultCount(database)).toBe(1);
    expect(repository.getWork(CHILD_WORK_1)).toMatchObject({ status: 'pending' });
    expect(repository.getWork(CHILD_WORK_2)).toMatchObject({ status: 'pending' });
    expect(repository.listAttempts(PARENT_WORK)[0]).toMatchObject({
      outcome: 'succeeded',
      finishedAt: T1,
    });
  });

  it.each<CompletionFailurePoint>([
    'after-result-written',
    'after-work-completed',
    'after-downstream-created',
  ])('%s 故障会完整回滚且随后可重试', (failurePoint) => {
    const { database, repository, downstream } = setup();
    const failing = new SqliteUnitOfWork(database, {
      failureInjector: (point) => {
        if (point === failurePoint) throw new Error(`injected:${point}`);
      },
    });

    expect(() => failing.completeTask(completionInput(downstream))).toThrow(
      expect.objectContaining({ code: 'UNIT_OF_WORK_FAILED' }),
    );
    expect(resultCount(database)).toBe(0);
    expect(repository.getWork(PARENT_WORK)).toMatchObject({
      status: 'processing',
      currentAttemptId: ATTEMPT_ID,
    });
    expect(repository.getWork(CHILD_WORK_1)).toBeNull();
    expect(repository.getWork(CHILD_WORK_2)).toBeNull();
    expect(repository.listAttempts(PARENT_WORK)[0]?.finishedAt).toBeNull();

    const retried = new SqliteUnitOfWork(database).completeTask(completionInput(downstream));
    expect(retried.work.status).toBe('succeeded');
    expect(resultCount(database)).toBe(1);
  });

  it('错误 owner 会回滚已写 result 且不创建下游工作', () => {
    const { database, repository, downstream } = setup();
    const unitOfWork = new SqliteUnitOfWork(database);

    try {
      unitOfWork.completeTask({ ...completionInput(downstream), owner: 'worker-b' });
      throw new Error('预期 owner 校验失败');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ code: 'WORK_LEASE_OWNER_MISMATCH' });
    }
    expect(resultCount(database)).toBe(0);
    expect(repository.getWork(PARENT_WORK)?.status).toBe('processing');
    expect(repository.getWork(CHILD_WORK_1)).toBeNull();
  });
});
