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
import { Money } from '../../src/domain/money.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteUsageRepository } from '../../src/infrastructure/sqlite/repositories/usage-repository.js';
import { SqliteWorkRepository } from '../../src/infrastructure/sqlite/repositories/work-repository.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/sqlite/unit-of-work.js';
import { ResourcePools, type ResourcePoolConfig } from '../../src/runtime/resource-pools.js';
import { RunScope } from '../../src/runtime/run-scope.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { TaskExecutor, type RuntimeIdFactory } from '../../src/runtime/task-executor.js';

const RUN_1 = runId('run_01J00000000000000000000000');
const RUN_2 = runId('run_01J00000000000000000000001');
const T0 = instant('2026-07-23T00:00:00.000Z');

const directories: string[] = [];
const connections: SqliteConnection[] = [];
const scopes: RunScope[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0)) {
    if (!scope.closing) await scope.shutdown('budget-test-cleanup');
  }
  for (const connection of connections.splice(0)) {
    if (connection.open) connection.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function poolConfigs(): Record<ResourceClass, ResourcePoolConfig> {
  return Object.fromEntries(
    RESOURCE_CLASSES.map((resourceClass) => [resourceClass, { concurrency: 1, maxQueue: 8 }]),
  ) as Record<ResourceClass, ResourcePoolConfig>;
}

function ids(seed = 10): RuntimeIdFactory {
  let attempt = seed;
  let event = seed;
  let work = seed;
  const body = '01J00000000000000000000000';
  const next = (prefix: string, value: number): string =>
    `${prefix}${body.slice(0, -2)}${value.toString(16).padStart(2, '0').toUpperCase()}`;
  return {
    attemptId: () => attemptId(next('attempt_', attempt++)),
    eventId: () => eventId(next('event_', event++)),
    workId: () => workId(next('work_', work++)),
    resultRef: (workItem) => `result:${workItem.workId}`,
  };
}

function defineTask(
  kind: 'test.paid' | 'test.cleanup',
  resourceClass: ResourceClass,
  handled: string[],
): TaskDefinition<{ value: string }, { value: string }> {
  return {
    kind,
    payloadVersion: 1,
    payloadSchema: z.object({ value: z.string() }).strict(),
    resultSchema: z.object({ value: z.string() }).strict(),
    resourceClass,
    retryPolicy: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    idempotencyKey: (payload) => `${kind}:${payload.value}`,
    handle: async (context, payload) => {
      handled.push(`${kind}:${payload.value}`);
      if (kind === 'test.paid') {
        context.usage?.record({
          provider: 'fixture-paid',
          providerRequestId: `${context.runId}:${payload.value}`,
          operation: 'generate',
          inputUnits: 0,
          outputUnits: 0,
          amount: Money.fromMicros(1n),
          occurredAt: T0,
          metadata: {},
        });
      }
      return payload;
    },
    next: () => [],
  };
}

function defineModule(tasks: readonly TaskDefinition<unknown, unknown>[]): PipelineModule {
  return {
    name: 'budget-test',
    taskDefinitions: () => tasks,
    migrations: () => [],
    capabilities: () => ['test:budget'],
  };
}

describe('budget stop', () => {
  it('预算写入后阻止付费 work，仍允许非付费收尾且按 run 隔离', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'data-search-next-budget-'));
    directories.push(directory);
    const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
    connections.push(database);
    migrateDatabase(database);
    const work = new SqliteWorkRepository(database);
    const usage = new SqliteUsageRepository(database);
    work.createRun({ runId: RUN_1, mode: 'test', configSnapshot: {}, budgetMicros: 1n, startedAt: T0 });
    work.createRun({ runId: RUN_2, mode: 'test', configSnapshot: {}, budgetMicros: 1n, startedAt: T0 });

    const handled: string[] = [];
    const registry = new TaskRegistry();
    registry.registerModule(
      defineModule([
        defineTask('test.paid', 'search-paid', handled),
        defineTask('test.cleanup', 'network-static', handled),
      ]),
    );
    registry.freeze();

    work.enqueueWork({
      workId: workId('work_01J00000000000000000000000'),
      runId: RUN_1,
      taskKind: 'test.paid',
      payloadVersion: 1,
      subjectKey: 'paid:first',
      payload: { value: 'run1-first' },
      priority: 10,
      readyAt: T0,
      createdAt: T0,
      eventId: eventId('event_01J00000000000000000000000'),
    });
    work.enqueueWork({
      workId: workId('work_01J00000000000000000000001'),
      runId: RUN_1,
      taskKind: 'test.paid',
      payloadVersion: 1,
      subjectKey: 'paid:second',
      payload: { value: 'run1-second' },
      priority: 5,
      readyAt: T0,
      createdAt: T0,
      eventId: eventId('event_01J00000000000000000000001'),
    });
    work.enqueueWork({
      workId: workId('work_01J00000000000000000000002'),
      runId: RUN_1,
      taskKind: 'test.cleanup',
      payloadVersion: 1,
      subjectKey: 'cleanup:first',
      payload: { value: 'run1-cleanup' },
      priority: 1,
      readyAt: T0,
      createdAt: T0,
      eventId: eventId('event_01J00000000000000000000002'),
    });
    work.enqueueWork({
      workId: workId('work_01J00000000000000000000003'),
      runId: RUN_2,
      taskKind: 'test.paid',
      payloadVersion: 1,
      subjectKey: 'paid:other-run',
      payload: { value: 'run2-paid' },
      priority: 1,
      readyAt: T0,
      createdAt: T0,
      eventId: eventId('event_01J00000000000000000000003'),
    });

    const pools1 = new ResourcePools(poolConfigs());
    const scope1 = new RunScope();
    scopes.push(scope1);
    const identifiers1 = ids();
    const executor1 = new TaskExecutor({
      registry,
      workRepository: work,
      unitOfWork: new SqliteUnitOfWork(database),
      pools: pools1,
      owner: 'budget-worker-1',
      idFactory: identifiers1,
      usageRepository: usage,
      now: () => T0,
    });
    const scheduler1 = new Scheduler({
      runId: RUN_1,
      owner: 'budget-worker-1',
      workRepository: work,
      executor: executor1,
      scope: scope1,
      idFactory: identifiers1,
      pools: pools1,
      registry,
      usageRepository: usage,
      now: () => T0,
      leaseDurationMs: 5_000,
    });

    await scheduler1.runUntilIdle();

    expect(work.getWork(workId('work_01J00000000000000000000000'))).toMatchObject({ status: 'succeeded' });
    expect(work.getWork(workId('work_01J00000000000000000000001'))).toMatchObject({ status: 'pending' });
    expect(work.getWork(workId('work_01J00000000000000000000002'))).toMatchObject({ status: 'succeeded' });
    expect(usage.budgetStatus(RUN_1)).toMatchObject({ exhausted: true });

    const pools2 = new ResourcePools(poolConfigs());
    const scope2 = new RunScope();
    scopes.push(scope2);
    const identifiers2 = ids(100);
    const executor2 = new TaskExecutor({
      registry,
      workRepository: work,
      unitOfWork: new SqliteUnitOfWork(database),
      pools: pools2,
      owner: 'budget-worker-2',
      idFactory: identifiers2,
      usageRepository: usage,
      now: () => T0,
    });
    const scheduler2 = new Scheduler({
      runId: RUN_2,
      owner: 'budget-worker-2',
      workRepository: work,
      executor: executor2,
      scope: scope2,
      idFactory: identifiers2,
      pools: pools2,
      registry,
      usageRepository: usage,
      now: () => T0,
      leaseDurationMs: 5_000,
    });

    await scheduler2.runUntilIdle();

    expect(work.getWork(workId('work_01J00000000000000000000003'))).toMatchObject({ status: 'succeeded' });
    expect(handled).toEqual(['test.paid:run1-first', 'test.cleanup:run1-cleanup', 'test.paid:run2-paid']);
  });
});
