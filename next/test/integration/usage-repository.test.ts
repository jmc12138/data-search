import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { eventId, instant, runId } from '../../src/domain/ids.js';
import { Money } from '../../src/domain/money.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteUsageRepository } from '../../src/infrastructure/sqlite/repositories/usage-repository.js';
import { SqliteWorkRepository } from '../../src/infrastructure/sqlite/repositories/work-repository.js';

const RUN_1 = runId('run_01J00000000000000000000000');
const RUN_2 = runId('run_01J00000000000000000000001');
const EVENT_1 = eventId('event_01J00000000000000000000000');
const EVENT_2 = eventId('event_01J00000000000000000000001');
const EVENT_3 = eventId('event_01J00000000000000000000002');
const T0 = instant('2026-07-23T00:00:00.000Z');
const T1 = instant('2026-07-23T00:00:01.000Z');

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
  usage: SqliteUsageRepository;
  work: SqliteWorkRepository;
} {
  const directory = mkdtempSync(join(tmpdir(), 'data-search-next-usage-'));
  temporaryDirectories.push(directory);
  const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
  openConnections.push(database);
  migrateDatabase(database);
  return {
    database,
    usage: new SqliteUsageRepository(database),
    work: new SqliteWorkRepository(database),
  };
}

function createRun(
  work: SqliteWorkRepository,
  id: typeof RUN_1,
  budget: Money | null,
): void {
  work.createRun({
    runId: id,
    mode: 'test',
    configSnapshot: {},
    budgetMicros: budget?.micros ?? null,
    startedAt: T0,
  });
}

describe('SqliteUsageRepository', () => {
  it('usage event 不可变，同一 provider request 只保留首次记录', () => {
    const { usage, work } = setup();
    createRun(work, RUN_1, null);

    const first = usage.record({
      eventId: EVENT_1,
      runId: RUN_1,
      provider: 'tavily',
      providerRequestId: 'request-1',
      operation: 'search',
      inputUnits: 10,
      outputUnits: 20,
      amount: Money.fromUsd('0.100001'),
      occurredAt: T0,
      metadata: { model: 'fixture' },
    });
    const retriedResponse = usage.record({
      eventId: EVENT_2,
      runId: RUN_1,
      provider: 'tavily',
      providerRequestId: 'request-1',
      operation: 'search',
      inputUnits: 999,
      outputUnits: 999,
      amount: Money.fromUsd('9.999999'),
      occurredAt: T1,
      metadata: { model: 'changed' },
    });

    expect(first.created).toBe(true);
    expect(Object.isFrozen(first.event)).toBe(true);
    expect(Object.isFrozen(first.event.metadata)).toBe(true);
    expect(() => {
      (first.event.metadata as { model: string }).model = 'mutated';
    }).toThrow(TypeError);
    expect(retriedResponse.created).toBe(false);
    expect(retriedResponse.event).toEqual(first.event);
    expect(usage.listForRun(RUN_1)).toHaveLength(1);
    expect(usage.spent(RUN_1).micros).toBe(100_001n);
  });

  it('不同 provider request 精确累加，重复响应不重复计费', () => {
    const { usage, work } = setup();
    createRun(work, RUN_1, null);
    usage.record({
      eventId: EVENT_1,
      runId: RUN_1,
      provider: 'flash',
      providerRequestId: 'request-a',
      operation: 'generate',
      inputUnits: 1,
      outputUnits: 2,
      amount: Money.fromMicros(1n),
      occurredAt: T0,
      metadata: {},
    });
    usage.record({
      eventId: EVENT_2,
      runId: RUN_1,
      provider: 'flash',
      providerRequestId: 'request-b',
      operation: 'generate',
      inputUnits: 3,
      outputUnits: 4,
      amount: Money.fromMicros(2n),
      occurredAt: T1,
      metadata: {},
    });
    usage.record({
      eventId: EVENT_3,
      runId: RUN_1,
      provider: 'flash',
      providerRequestId: 'request-b',
      operation: 'generate',
      inputUnits: 3,
      outputUnits: 4,
      amount: Money.fromMicros(2n),
      occurredAt: T1,
      metadata: {},
    });

    expect(usage.spent(RUN_1).micros).toBe(3n);
    expect(usage.listForRun(RUN_1)).toHaveLength(2);
  });

  it('预算按 run 隔离并在写入后立即可见', () => {
    const { usage, work } = setup();
    createRun(work, RUN_1, Money.fromUsd('1.000000'));
    createRun(work, RUN_2, Money.fromUsd('2.000000'));
    usage.record({
      eventId: EVENT_1,
      runId: RUN_1,
      provider: 'tavily',
      providerRequestId: 'run-1-request',
      operation: 'search',
      inputUnits: 0,
      outputUnits: 0,
      amount: Money.fromUsd('1.000000'),
      occurredAt: T0,
      metadata: {},
    });
    usage.record({
      eventId: EVENT_2,
      runId: RUN_2,
      provider: 'tavily',
      providerRequestId: 'run-2-request',
      operation: 'search',
      inputUnits: 0,
      outputUnits: 0,
      amount: Money.fromUsd('0.500000'),
      occurredAt: T0,
      metadata: {},
    });

    expect(usage.budgetStatus(RUN_1)).toMatchObject({ exhausted: true });
    expect(usage.budgetStatus(RUN_1).spent.micros).toBe(1_000_000n);
    expect(usage.budgetStatus(RUN_1).budget?.micros).toBe(1_000_000n);
    expect(usage.budgetStatus(RUN_2)).toMatchObject({ exhausted: false });
    expect(usage.budgetStatus(RUN_2).spent.micros).toBe(500_000n);
    expect(usage.budgetStatus(RUN_2).budget?.micros).toBe(2_000_000n);
  });
});
