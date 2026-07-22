import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskRegistry } from '../../src/application/registry.js';
import {
  RESOURCE_CLASSES,
  type PipelineModule,
  type ResourceClass,
  type TaskDefinition,
} from '../../src/application/modules.js';
import { attemptId, eventId, instant, runId, workId, type Instant } from '../../src/domain/ids.js';
import { HttpResponseError, ProviderResponseValidationError } from '../../src/runtime/error-classifier.js';
import { ResourcePools, type ResourcePoolConfig } from '../../src/runtime/resource-pools.js';
import { RunScope } from '../../src/runtime/run-scope.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { TaskExecutor, type RuntimeIdFactory } from '../../src/runtime/task-executor.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/sqlite/unit-of-work.js';
import { SqliteWorkRepository } from '../../src/infrastructure/sqlite/repositories/work-repository.js';

const RUN_ID = runId('run_01J00000000000000000000000');
const PARENT_WORK = workId('work_01J00000000000000000000000');
const CHILD_WORK = workId('work_01J00000000000000000000001');
const T0 = instant('2026-07-23T00:00:00.000Z');
const T1 = instant('2026-07-23T00:00:01.000Z');

const temporaryDirectories: string[] = [];
const openConnections: SqliteConnection[] = [];
const openScopes: RunScope[] = [];

afterEach(async () => {
  for (const scope of openScopes.splice(0)) {
    if (!scope.closing) await scope.shutdown('test-cleanup');
  }
  for (const connection of openConnections.splice(0)) {
    if (connection.open) connection.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function poolConfigs(): Record<ResourceClass, ResourcePoolConfig> {
  return Object.fromEntries(
    RESOURCE_CLASSES.map((resourceClass) => [
      resourceClass,
      { concurrency: 1, maxQueue: 4 },
    ]),
  ) as Record<ResourceClass, ResourcePoolConfig>;
}

function idFactory(): RuntimeIdFactory {
  let attempt = 0;
  let event = 10;
  let work = 1;
  const body = '01J00000000000000000000000';
  const nextId = (prefix: string, value: number): string =>
    `${prefix}${body.slice(0, -1)}${(value % 36).toString(36).toUpperCase()}`;
  return {
    attemptId: () => attemptId(nextId('attempt_', attempt++)),
    eventId: () => eventId(nextId('event_', event++)),
    workId: () => workId(nextId('work_', work++)),
    resultRef: (workItem) => `result:${workItem.workId}`,
  };
}

function defineEchoTask(input: {
  handle(payload: { value: string }): Promise<{ value: string }>;
}): TaskDefinition<{ value: string }, { value: string }> {
  return {
    kind: 'test.echo',
    payloadVersion: 1,
    payloadSchema: z.object({ value: z.string() }).strict(),
    resultSchema: z.object({ value: z.string() }).strict(),
    resourceClass: 'network-static',
    retryPolicy: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 },
    idempotencyKey: (payload) => `test.echo:${payload.value}`,
    handle: (_context, payload) => input.handle(payload),
    next: (result) =>
      result.value === 'parent'
        ? [
            {
              taskKind: 'test.echo',
              payloadVersion: 1,
              subjectKey: 'child:one',
              payload: { value: 'child' },
            },
          ]
        : [],
  };
}

function defineModule(task: TaskDefinition<unknown, unknown>): PipelineModule {
  return {
    name: 'scheduler-test',
    taskDefinitions: () => [task],
    migrations: () => [],
    capabilities: () => ['test:scheduler'],
  };
}

function setup(task: TaskDefinition<unknown, unknown>, now: () => Instant = () => T0): {
  database: SqliteConnection;
  repository: SqliteWorkRepository;
  scheduler: Scheduler;
  scope: RunScope;
} {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-scheduler-'));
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
    taskKind: 'test.echo',
    payloadVersion: 1,
    subjectKey: 'parent:one',
    payload: { value: 'parent' },
    priority: 10,
    readyAt: T0,
    createdAt: T0,
    eventId: eventId('event_01J00000000000000000000000'),
  });

  const registry = new TaskRegistry();
  registry.registerModule(defineModule(task));
  registry.freeze();
  const scope = new RunScope();
  openScopes.push(scope);
  const identifiers = idFactory();
  const pools = new ResourcePools(poolConfigs());
  const executor = new TaskExecutor({
    registry,
    workRepository: repository,
    unitOfWork: new SqliteUnitOfWork(database),
    pools,
    owner: 'scheduler-test-worker',
    idFactory: identifiers,
    now,
  });
  const scheduler = new Scheduler({
    runId: RUN_ID,
    owner: 'scheduler-test-worker',
    workRepository: repository,
    executor,
    scope,
    idFactory: identifiers,
    pools,
    registry,
    now,
    leaseDurationMs: 5000,
    workerCount: 1,
  });
  return { database, repository, scheduler, scope };
}

describe('Scheduler and TaskExecutor', () => {
  it('registry 驱动 handler，成功结果和下游 work 原子提交', async () => {
    const handled: string[] = [];
    const { repository, scheduler } = setup(
      defineEchoTask({
        handle: async (payload) => {
          handled.push(payload.value);
          return payload;
        },
      }),
    );

    await scheduler.runUntilIdle();

    expect(handled).toEqual(['parent', 'child']);
    expect(repository.getWork(PARENT_WORK)).toMatchObject({ status: 'succeeded' });
    expect(repository.getWork(CHILD_WORK)).toMatchObject({ status: 'succeeded' });
    expect(repository.listAttempts(PARENT_WORK)[0]).toMatchObject({ outcome: 'succeeded' });
    expect(repository.listAttempts(CHILD_WORK)[0]).toMatchObject({ outcome: 'succeeded' });
    expect(
      repository.listEvents(PARENT_WORK).map((event) => event.eventType),
    ).toContain('succeed');
    expect(
      repository.listEvents(CHILD_WORK).map((event) => event.eventType),
    ).toContain('succeed');
  });

  it('可重试错误进入 retry_wait，时间到后 scheduler 自动 release 并再次执行', async () => {
    let now: Instant = T0;
    let calls = 0;
    const setupResult = setup(
      defineEchoTask({
        handle: async (payload) => {
          calls++;
          if (calls === 1) throw new HttpResponseError({ statusCode: 503 });
          return payload;
        },
      }),
      () => now,
    );
    const { repository } = setupResult;
    await expect(setupResult.scheduler.runOnce()).resolves.toMatchObject({ disposition: 'retry' });
    expect(repository.getWork(PARENT_WORK)).toMatchObject({ status: 'retry_wait' });

    now = T1;
    await expect(setupResult.scheduler.runOnce()).resolves.toMatchObject({ disposition: 'succeeded' });
    expect(repository.getWork(PARENT_WORK)).toMatchObject({ status: 'succeeded' });
    expect(repository.listAttempts(PARENT_WORK).map((attempt) => attempt.outcome)).toEqual([
      'retry',
      'succeeded',
    ]);
  });

  it('payload 校验和 malformed provider response 都不进入 retry', async () => {
    const invalidPayload = setup(
      defineEchoTask({ handle: async (payload) => payload }),
    );
    invalidPayload.database
      .prepare('UPDATE work_items SET payload_json = ? WHERE work_id = ?')
      .run(JSON.stringify({ value: 42 }), PARENT_WORK);
    await expect(invalidPayload.scheduler.runOnce()).resolves.toMatchObject({
      disposition: 'failed',
      errorCode: 'TASK_PAYLOAD_INVALID',
    });
    expect(invalidPayload.repository.getWork(PARENT_WORK)).toMatchObject({ status: 'failed' });

    const invalidVersion = setup(
      defineEchoTask({ handle: async (payload) => payload }),
    );
    invalidVersion.database
      .prepare('UPDATE work_items SET payload_version = ? WHERE work_id = ?')
      .run(2, PARENT_WORK);
    await expect(invalidVersion.scheduler.runOnce()).resolves.toMatchObject({
      disposition: 'failed',
      errorCode: 'TASK_PAYLOAD_VERSION_INVALID',
    });
    expect(invalidVersion.repository.getWork(PARENT_WORK)).toMatchObject({ status: 'failed' });

    const malformed = setup(
      defineEchoTask({
        handle: async () => {
          throw new ProviderResponseValidationError('fixture-provider');
        },
      }),
    );
    await expect(malformed.scheduler.runOnce()).resolves.toMatchObject({
      disposition: 'failed',
      errorCode: 'PROVIDER_RESPONSE_INVALID',
    });
    expect(malformed.repository.getWork(PARENT_WORK)).toMatchObject({ status: 'failed' });
  });
});
