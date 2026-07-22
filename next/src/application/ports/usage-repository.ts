import type { JsonValue } from '../../domain/errors.js';
import type { EventId, Instant, RunId } from '../../domain/ids.js';
import type { Money } from '../../domain/money.js';

export interface UsageEventInput {
  readonly eventId: EventId;
  readonly runId: RunId;
  readonly provider: string;
  readonly providerRequestId: string;
  readonly operation: string;
  readonly inputUnits: number;
  readonly outputUnits: number;
  readonly amount: Money;
  readonly occurredAt: Instant;
  readonly metadata: JsonValue;
}

export interface UsageEvent extends UsageEventInput {}

export interface RecordUsageResult {
  readonly created: boolean;
  readonly event: UsageEvent;
}

export interface BudgetStatus {
  readonly spent: Money;
  readonly budget: Money | null;
  readonly exhausted: boolean;
}

export interface UsageRepository {
  record(input: UsageEventInput): RecordUsageResult;
  listForRun(runId: RunId): readonly UsageEvent[];
  spent(runId: RunId): Money;
  budgetStatus(runId: RunId): BudgetStatus;
}
