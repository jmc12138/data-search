import type {
  BudgetStatus,
  RecordUsageResult,
  UsageEvent,
  UsageEventInput,
  UsageRepository,
} from '../../../application/ports/usage-repository.js';
import { AppError, isAppError, type JsonValue } from '../../../domain/errors.js';
import { eventId, instant, runId, type RunId } from '../../../domain/ids.js';
import { Money } from '../../../domain/money.js';
import type { SqliteConnection } from '../connection.js';

interface UsageRow {
  event_id: string;
  run_id: string;
  provider: string;
  provider_request_id: string;
  operation: string;
  input_units: number;
  output_units: number;
  amount_micros: number | bigint;
  occurred_at: string;
  metadata_json: string;
}

function usageError(code: string, message: string, cause?: unknown, retryable = false): never {
  throw new AppError({ code, message, retryable, cause });
}

function requireNonBlank(value: string, field: string): void {
  if (!value.trim()) usageError('USAGE_INPUT_INVALID', `${field} 不能为空`);
}

function requireUnits(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    usageError('USAGE_INPUT_INVALID', `${field} 必须是非负安全整数`);
  }
}

function freezeJson(value: JsonValue): JsonValue {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) freezeJson(nested);
    Object.freeze(value);
  }
  return value;
}

export class SqliteUsageRepository implements UsageRepository {
  constructor(private readonly database: SqliteConnection) {}

  record(input: UsageEventInput): RecordUsageResult {
    requireNonBlank(input.provider, 'provider');
    requireNonBlank(input.providerRequestId, 'providerRequestId');
    requireNonBlank(input.operation, 'operation');
    requireUnits(input.inputUnits, 'inputUnits');
    requireUnits(input.outputUnits, 'outputUnits');

    return this.writeTransaction(() => {
      const inserted = this.database
        .prepare<
          [string, string, string, string, string, number, number, bigint, string, string]
        >(
          `INSERT INTO usage_events (
             event_id, run_id, provider, provider_request_id, operation,
             input_units, output_units, amount_micros, occurred_at, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(provider, provider_request_id) DO NOTHING`,
        )
        .run(
          input.eventId,
          input.runId,
          input.provider,
          input.providerRequestId,
          input.operation,
          input.inputUnits,
          input.outputUnits,
          input.amount.micros,
          input.occurredAt,
          JSON.stringify(input.metadata),
        );
      const row = this.database
        .prepare<[string, string], UsageRow>(
          'SELECT * FROM usage_events WHERE provider = ? AND provider_request_id = ?',
        )
        .get(input.provider, input.providerRequestId);
      if (!row) usageError('USAGE_REPOSITORY_CORRUPT', 'usage insert 后找不到事件');
      return Object.freeze({ created: inserted.changes === 1, event: this.toEvent(row) });
    });
  }

  listForRun(id: RunId): readonly UsageEvent[] {
    return Object.freeze(
      this.database
        .prepare<[string], UsageRow>(
          'SELECT * FROM usage_events WHERE run_id = ? ORDER BY occurred_at, event_id',
        )
        .all(id)
        .map((row) => this.toEvent(row)),
    );
  }

  spent(id: RunId): Money {
    const micros = this.database
      .prepare<[string], { amount_micros: number | bigint }>(
        'SELECT amount_micros FROM usage_events WHERE run_id = ?',
      )
      .all(id)
      .reduce((total, row) => total + BigInt(row.amount_micros), 0n);
    return Money.fromMicros(micros);
  }

  budgetStatus(id: RunId): BudgetStatus {
    const row = this.database
      .prepare<[string], { budget_micros: number | bigint | null }>(
        'SELECT budget_micros FROM pipeline_runs WHERE run_id = ?',
      )
      .get(id);
    if (!row) usageError('RUN_NOT_FOUND', `run 不存在: ${id}`);
    const spent = this.spent(id);
    const budget = row.budget_micros === null ? null : Money.fromMicros(row.budget_micros);
    return Object.freeze({
      spent,
      budget,
      exhausted: budget !== null && spent.compare(budget) >= 0,
    });
  }

  private writeTransaction<Result>(operation: () => Result): Result {
    try {
      return this.database.transaction(operation).immediate();
    } catch (cause) {
      if (isAppError(cause)) throw cause;
      const sqliteCode =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '';
      usageError(
        'USAGE_REPOSITORY_WRITE_FAILED',
        'usage repository 事务失败',
        cause,
        sqliteCode === 'SQLITE_BUSY',
      );
    }
  }

  private toEvent(row: UsageRow): UsageEvent {
    return Object.freeze({
      eventId: eventId(row.event_id),
      runId: runId(row.run_id),
      provider: row.provider,
      providerRequestId: row.provider_request_id,
      operation: row.operation,
      inputUnits: row.input_units,
      outputUnits: row.output_units,
      amount: Money.fromMicros(row.amount_micros),
      occurredAt: instant(row.occurred_at),
      metadata: freezeJson(JSON.parse(row.metadata_json) as JsonValue),
    });
  }
}
