import type { TaskRegistry } from '../application/registry.js';
import type {
  NewWorkItem,
  TaskContext,
  TaskUsageEvent,
  TaskUsageRecorder,
  TaskDefinition,
} from '../application/modules.js';
import type { UnitOfWork } from '../application/ports/unit-of-work.js';
import type {
  EnqueueWorkInput,
  WorkRecord,
  WorkRepository,
} from '../application/ports/work-repository.js';
import type { UsageRepository } from '../application/ports/usage-repository.js';
import { AppError, type JsonValue } from '../domain/errors.js';
import type { AttemptId, EventId, Instant, WorkId } from '../domain/ids.js';
import { classifyError, type ClassifiedError } from './error-classifier.js';
import { ResourcePools } from './resource-pools.js';
import { decideRetry, type RetryDecision } from './retry-policy.js';

export interface RuntimeIdFactory {
  attemptId(): AttemptId;
  eventId(): EventId;
  workId(): WorkId;
  resultRef(work: WorkRecord): string;
}

export type TaskExecutionOutcome =
  | Readonly<{
      disposition: 'succeeded';
      work: WorkRecord;
      downstream: readonly WorkRecord[];
    }>
  | Readonly<{
      disposition: 'retry';
      work: WorkRecord;
      nextAttemptAt: Instant;
      errorCode: string;
    }>
  | Readonly<{
      disposition: 'failed';
      work: WorkRecord;
      errorCode: string;
    }>
  | Readonly<{
      disposition: 'cancelled';
      work: WorkRecord;
      errorCode: string;
    }>;

export interface TaskExecutorOptions {
  readonly registry: TaskRegistry;
  readonly workRepository: WorkRepository;
  readonly unitOfWork: UnitOfWork;
  readonly pools: ResourcePools;
  readonly owner: string;
  readonly idFactory: RuntimeIdFactory;
  readonly now?: () => Instant;
  readonly randomValue?: () => number;
  readonly usageRepository?: UsageRepository;
}

function executorError(code: string, message: string, cause?: unknown): AppError {
  return new AppError({ code, message, retryable: false, cause });
}

function errorMessage(error: ClassifiedError): string {
  return error.message.slice(0, 1000);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item));
  if (typeof value !== 'object') return false;
  return Object.values(value).every((item) => isJsonValue(item));
}

function childInput(
  parent: WorkRecord,
  next: NewWorkItem,
  now: Instant,
  ids: RuntimeIdFactory,
): EnqueueWorkInput {
  return {
    workId: ids.workId(),
    runId: parent.runId,
    taskKind: next.taskKind,
    payloadVersion: next.payloadVersion,
    subjectKey: next.subjectKey,
    payload: next.payload,
    priority: 0,
    readyAt: now,
    createdAt: now,
    eventId: ids.eventId(),
  };
}

function abortError(): Error {
  return new DOMException('操作已取消', 'AbortError');
}

export class TaskExecutor {
  readonly #registry: TaskRegistry;
  readonly #workRepository: WorkRepository;
  readonly #unitOfWork: UnitOfWork;
  readonly #pools: ResourcePools;
  readonly #owner: string;
  readonly #idFactory: RuntimeIdFactory;
  readonly #now: () => Instant;
  readonly #randomValue: () => number;
  readonly #usageRepository: UsageRepository | undefined;

  constructor(options: TaskExecutorOptions) {
    if (!options.owner.trim()) throw executorError('TASK_EXECUTOR_OWNER_INVALID', 'owner 不能为空');
    this.#registry = options.registry;
    this.#workRepository = options.workRepository;
    this.#unitOfWork = options.unitOfWork;
    this.#pools = options.pools;
    this.#owner = options.owner;
    this.#idFactory = options.idFactory;
    this.#now = options.now ?? (() => new Date().toISOString() as Instant);
    this.#randomValue = options.randomValue ?? Math.random;
    this.#usageRepository = options.usageRepository;
  }

  async execute(work: WorkRecord, signal: AbortSignal): Promise<TaskExecutionOutcome> {
    let definition: TaskDefinition<unknown, unknown> | undefined;
    const usageEvents: TaskUsageEvent[] = [];
    try {
      definition = this.#registry.getTaskDefinition(work.taskKind);
      if (work.payloadVersion !== definition.payloadVersion) {
        throw executorError(
          'TASK_PAYLOAD_VERSION_INVALID',
          `${work.taskKind} payloadVersion 不匹配`,
        );
      }
      const lease = await this.#pools.acquire(definition.resourceClass, signal);
      try {
        if (signal.aborted) throw abortError();
        const context: TaskContext = {
          runId: work.runId,
          workId: work.workId,
          attemptId: work.currentAttemptId ?? this.#idFactory.attemptId(),
          signal,
          usage: this.createUsageRecorder(usageEvents),
        };
        const execution = await this.#registry.execute(work.taskKind, context, work.payload);
        if (signal.aborted) throw abortError();
        const result = execution.result;
        if (!isJsonValue(result)) {
          throw executorError('TASK_RESULT_NOT_JSON', `${work.taskKind} result 必须是 JSON 值`);
        }
        const now = this.#now();
        const downstreamInputs = execution.next.map((next) => childInput(work, next, now, this.#idFactory));
        lease.release();
        await this.flushUsage(work.runId, usageEvents);
        const completed = await this.withSqliteWrite(() =>
          this.#unitOfWork.completeTask({
            workId: work.workId,
            owner: this.#owner,
            eventId: this.#idFactory.eventId(),
            now,
            result: {
              resultRef: this.#idFactory.resultRef(work),
              resultKind: work.taskKind,
              value: result,
            },
            downstream: downstreamInputs,
          }),
        );
        return Object.freeze({
          disposition: 'succeeded',
          work: completed.work,
          downstream: Object.freeze(completed.downstream.map((item) => item.work)),
        });
      } finally {
        lease.release();
      }
    } catch (cause) {
      return this.handleFailure(
        work,
        definition,
        signal.aborted ? abortError() : cause,
        usageEvents,
      );
    }
  }

  private async handleFailure(
    work: WorkRecord,
    definition: TaskDefinition<unknown, unknown> | undefined,
    cause: unknown,
    usageEvents: readonly TaskUsageEvent[],
  ): Promise<TaskExecutionOutcome> {
    try {
      await this.flushUsage(work.runId, usageEvents);
    } catch (usageCause) {
      cause = usageCause;
    }
    const now = this.#now();
    const classified = classifyError(cause, { now });
    if (classified.category === 'cancelled') {
      const cancelled = await this.withSqliteWrite(() =>
        this.#workRepository.cancelWork({
          workId: work.workId,
          owner: this.#owner,
          eventId: this.#idFactory.eventId(),
          now,
          reason: classified.code,
        }),
      );
      return Object.freeze({ disposition: 'cancelled', work: cancelled, errorCode: classified.code });
    }
    if (!definition) {
      const failed = await this.withSqliteWrite(() =>
        this.#workRepository.failWork({
          workId: work.workId,
          owner: this.#owner,
          eventId: this.#idFactory.eventId(),
          now,
          errorCode: classified.code,
          errorMessage: errorMessage(classified),
        }),
      );
      return Object.freeze({ disposition: 'failed', work: failed, errorCode: classified.code });
    }

    const decision: RetryDecision = decideRetry({
      policy: definition.retryPolicy,
      attemptCount: work.attemptCount,
      error: classified,
      now,
      randomValue: this.#randomValue(),
    });
    if (decision.kind === 'retry') {
      const retried = await this.withSqliteWrite(() =>
        this.#workRepository.retryWork({
          workId: work.workId,
          owner: this.#owner,
          eventId: this.#idFactory.eventId(),
          now,
          nextAttemptAt: decision.nextAttemptAt,
          errorCode: classified.code,
          errorMessage: errorMessage(classified),
        }),
      );
      return Object.freeze({
        disposition: 'retry',
        work: retried,
        nextAttemptAt: decision.nextAttemptAt,
        errorCode: classified.code,
      });
    }
    const failed = await this.withSqliteWrite(() =>
      this.#workRepository.failWork({
        workId: work.workId,
        owner: this.#owner,
        eventId: this.#idFactory.eventId(),
        now,
        errorCode: classified.code,
        errorMessage: errorMessage(classified),
      }),
    );
    return Object.freeze({ disposition: 'failed', work: failed, errorCode: classified.code });
  }

  private async withSqliteWrite<Result>(operation: () => Result): Promise<Result> {
    const lease = await this.#pools.acquire('sqlite-write');
    try {
      return operation();
    } finally {
      lease.release();
    }
  }

  private createUsageRecorder(events: TaskUsageEvent[]): TaskUsageRecorder | undefined {
    if (!this.#usageRepository) return undefined;
    return Object.freeze({
      record: (input: TaskUsageEvent) => {
        events.push(Object.freeze({ ...input }));
      },
    });
  }

  private async flushUsage(runId: WorkRecord['runId'], events: readonly TaskUsageEvent[]): Promise<void> {
    if (!this.#usageRepository || events.length === 0) return;
    await this.withSqliteWrite(() => {
      for (const usage of events) {
        this.#usageRepository?.record({
          ...usage,
          eventId: this.#idFactory.eventId(),
          runId,
        });
      }
    });
  }
}
