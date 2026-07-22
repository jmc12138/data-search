import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskRegistry } from '../../src/application/registry.js';
import { RESOURCE_CLASSES, type ResourceClass } from '../../src/application/modules.js';
import { artifactId, attemptId, documentId, eventId, instant, resourceId, runId, workId } from '../../src/domain/ids.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/sqlite/unit-of-work.js';
import { SqliteWorkRepository } from '../../src/infrastructure/sqlite/repositories/work-repository.js';
import { createTestSourceModule, TEST_SOURCE_TASK_KINDS } from '../../src/modules/test-source/index.js';
import { ResourcePools, type ResourcePoolConfig } from '../../src/runtime/resource-pools.js';
import { RunScope } from '../../src/runtime/run-scope.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { TaskExecutor, type RuntimeIdFactory } from '../../src/runtime/task-executor.js';

const RUN_ID = runId('run_01J00000000000000000000000');
const SEED_WORK_ID = workId('work_01J00000000000000000000000');
const T0 = instant('2026-07-23T00:00:00.000Z');

const directories: string[] = [];
const connections: SqliteConnection[] = [];
const scopes: RunScope[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0)) {
    if (!scope.closing) await scope.shutdown('test-source-replay-cleanup');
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

function ids(): RuntimeIdFactory {
  let attempt = 10;
  let event = 10;
  let work = 1;
  const body = '01J00000000000000000000000';
  const next = (prefix: string, value: number): string =>
    `${prefix}${body.slice(0, -2)}${value.toString(16).padStart(2, '0').toUpperCase()}`;
  return {
    attemptId: () => attemptId(next('attempt_', attempt++)),
    eventId: () => eventId(next('event_', event++)),
    workId: () => workId(next('work_', work++)),
    resultRef: (work) => `result:${work.workId}`,
  };
}

describe('test-source offline replay', () => {
  it('真实 scheduler 和 SQLite repository 完成 Resource 到 Document 的四步 work 链', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'data-search-next-test-source-'));
    directories.push(directory);
    const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
    connections.push(database);
    migrateDatabase(database);
    const repository = new SqliteWorkRepository(database);
    repository.createRun({ runId: RUN_ID, mode: 'replay', configSnapshot: {}, budgetMicros: null, startedAt: T0 });
    repository.enqueueWork({
      workId: SEED_WORK_ID,
      runId: RUN_ID,
      taskKind: TEST_SOURCE_TASK_KINDS.discover,
      payloadVersion: 1,
      subjectKey: 'fixture:one',
      payload: {
        sourceKey: 'fixture:one',
        url: 'https://example.com/manual#section',
        content: '设备清单\nExample RX-1',
        mediaType: 'text/plain',
      },
      priority: 10,
      readyAt: T0,
      createdAt: T0,
      eventId: eventId('event_01J00000000000000000000000'),
    });

    const registry = new TaskRegistry();
    registry.registerModule(
      createTestSourceModule({
        resourceId: resourceId('resource_01J00000000000000000000000'),
        artifactId: artifactId('artifact_01J00000000000000000000000'),
        documentId: documentId('document_01J00000000000000000000000'),
        now: T0,
      }),
    );
    registry.freeze();
    const scope = new RunScope();
    scopes.push(scope);
    const pools = new ResourcePools(poolConfigs());
    const identifiers = ids();
    const executor = new TaskExecutor({
      registry,
      workRepository: repository,
      unitOfWork: new SqliteUnitOfWork(database),
      pools,
      owner: 'test-source-replay-worker',
      idFactory: identifiers,
      now: () => T0,
    });
    const scheduler = new Scheduler({
      runId: RUN_ID,
      owner: 'test-source-replay-worker',
      workRepository: repository,
      executor,
      scope,
      idFactory: identifiers,
      pools,
      registry,
      now: () => T0,
      leaseDurationMs: 5_000,
    });

    await scheduler.runUntilIdle();

    const rows = database
      .prepare<[string], { task_kind: string; status: string }>(
        'SELECT task_kind, status FROM work_items WHERE run_id = ? ORDER BY created_at, work_id',
      )
      .all(RUN_ID);
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.status === 'succeeded')).toBe(true);
    expect(rows.map((row) => row.task_kind)).toEqual([
      TEST_SOURCE_TASK_KINDS.discover,
      TEST_SOURCE_TASK_KINDS.fetch,
      TEST_SOURCE_TASK_KINDS.parse,
      TEST_SOURCE_TASK_KINDS.afterDocument,
    ]);
    expect(database.prepare<[string], { count: number }>('SELECT COUNT(*) AS count FROM task_results WHERE work_id IN (SELECT work_id FROM work_items WHERE run_id = ?)').get(RUN_ID)?.count).toBe(4);
  });
});
