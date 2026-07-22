import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RESOURCE_CLASSES, type ResourceClass } from '../../src/application/modules.js';
import { AppError } from '../../src/domain/errors.js';
import { attemptId, eventId, instant, runId, workId, type Instant } from '../../src/domain/ids.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteWorkRepository } from '../../src/infrastructure/sqlite/repositories/work-repository.js';
import { ResourcePools, type ResourcePoolConfig } from '../../src/runtime/resource-pools.js';
import { LeaseRecovery } from '../../src/runtime/recovery.js';
import type { RuntimeIdFactory } from '../../src/runtime/task-executor.js';

const RUN_ID = runId('run_01J00000000000000000000000');
const WORK_ID = workId('work_01J00000000000000000000000');
const T0 = instant('2026-07-23T00:00:00.000Z');
const T1 = instant('2026-07-23T00:00:01.000Z');
const T5 = instant('2026-07-23T00:00:05.000Z');
const T10 = instant('2026-07-23T00:00:10.000Z');

const directories: string[] = [];
const connections: SqliteConnection[] = [];

afterEach(() => {
  for (const connection of connections.splice(0)) {
    if (connection.open) connection.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function poolConfigs(): Record<ResourceClass, ResourcePoolConfig> {
  return Object.fromEntries(
    RESOURCE_CLASSES.map((resourceClass) => [resourceClass, { concurrency: 1, maxQueue: 4 }]),
  ) as Record<ResourceClass, ResourcePoolConfig>;
}

function ids(): RuntimeIdFactory {
  let attempt = 1;
  let event = 10;
  let work = 1;
  const body = '01J00000000000000000000000';
  const next = (prefix: string, value: number): string =>
    `${prefix}${body.slice(0, -1)}${value.toString(36).toUpperCase()}`;
  return {
    attemptId: () => attemptId(next('attempt_', attempt++)),
    eventId: () => eventId(next('event_', event++)),
    workId: () => workId(next('work_', work++)),
    resultRef: (workItem) => `result:${workItem.workId}`,
  };
}

function setup(
  now: () => Instant = () => T0,
  recoveryOptions: Readonly<{ leaseDurationMs?: number; renewIntervalMs?: number }> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-recovery-'));
  directories.push(directory);
  const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
  connections.push(database);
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
    workId: WORK_ID,
    runId: RUN_ID,
    taskKind: 'test.recovery',
    payloadVersion: 1,
    subjectKey: 'recovery:one',
    payload: { value: 'fixture' },
    priority: 1,
    readyAt: T0,
    createdAt: T0,
    eventId: eventId('event_01J00000000000000000000000'),
  });
  const pools = new ResourcePools(poolConfigs());
  const recovery = new LeaseRecovery({
    runId: RUN_ID,
    owner: 'worker-a',
    workRepository: repository,
    pools,
    idFactory: ids(),
    now,
    leaseDurationMs: recoveryOptions.leaseDurationMs ?? 9_000,
    retryDelayMs: 1_000,
    renewIntervalMs: recoveryOptions.renewIntervalMs,
  });
  return { database, repository, recovery };
}

function claim(repository: SqliteWorkRepository, leaseUntil: Instant = T5) {
  return repository.claimNext({
    runId: RUN_ID,
    owner: 'worker-a',
    attemptId: attemptId('attempt_01J00000000000000000000000'),
    eventId: eventId('event_01J00000000000000000000001'),
    now: T0,
    leaseUntil,
  });
}

describe('LeaseRecovery', () => {
  it('为活动 attempt 续租并同步 work 与 attempt lease', async () => {
    const { repository, recovery } = setup(() => T1);
    const claimed = claim(repository);
    expect(claimed).not.toBeNull();

    const renewed = await recovery.renew(claimed!);

    expect(renewed.leaseUntil).toBe(T10);
    expect(repository.listAttempts(WORK_ID)[0]?.leaseUntil).toBe(T10);
    expect(repository.listEvents(WORK_ID).map((event) => event.eventType)).toContain('renew-lease');
  });

  it('过期 sweep 只恢复一次，旧 owner 的延迟完成被拒绝', async () => {
    const { repository, recovery } = setup(() => T5);
    const claimed = claim(repository);
    expect(claimed).not.toBeNull();

    await expect(recovery.sweep()).resolves.toMatchObject({ scanned: 1, recovered: 1 });
    await expect(recovery.sweep()).resolves.toMatchObject({ scanned: 0, recovered: 0 });
    expect(repository.getWork(WORK_ID)).toMatchObject({ status: 'retry_wait' });
    expect(repository.listAttempts(WORK_ID)[0]).toMatchObject({ outcome: 'lease_expired' });
    expectAppError(
      () =>
        repository.succeedWork({
          workId: WORK_ID,
          owner: 'worker-a',
          eventId: eventId('event_01J00000000000000000000002'),
          now: T5,
          resultRef: 'result:late',
        }),
      'WORK_INVALID_TRANSITION',
    );
  });

  it('heartbeat 在长任务期间定期续租', async () => {
    const { repository, recovery } = setup(() => T0, {
      leaseDurationMs: 6_000,
      renewIntervalMs: 5,
    });
    const claimed = claim(repository);
    expect(claimed).not.toBeNull();
    const controller = new AbortController();
    const heartbeat = recovery.startHeartbeat(claimed!, controller.signal);

    await new Promise((resolve) => setTimeout(resolve, 20));
    heartbeat.stop();
    controller.abort();

    expect(repository.listEvents(WORK_ID).map((event) => event.eventType)).toContain('renew-lease');
  });
});

function expectAppError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`预期抛出 ${code}`);
}
