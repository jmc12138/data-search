import type { RunId, Instant } from '../domain/ids.js';
import { addMilliseconds } from '../domain/ids.js';
import type { WorkRepository } from '../application/ports/work-repository.js';
import type { TaskRegistry } from '../application/registry.js';
import type { UsageRepository } from '../application/ports/usage-repository.js';
import { AppError, isAppError } from '../domain/errors.js';
import { ResourcePools } from './resource-pools.js';
import { LeaseRecovery } from './recovery.js';
import { BudgetController } from './budget.js';
import { RunScope } from './run-scope.js';
import { TaskExecutor, type RuntimeIdFactory, type TaskExecutionOutcome } from './task-executor.js';

export type SchedulerRunResult =
  | Readonly<{ disposition: 'idle'; processed: number }>
  | (TaskExecutionOutcome & Readonly<{ processed: number }>);

export interface SchedulerOptions {
  readonly runId: RunId;
  readonly owner: string;
  readonly workRepository: WorkRepository;
  readonly executor: TaskExecutor;
  readonly scope: RunScope;
  readonly idFactory: RuntimeIdFactory;
  readonly pools: ResourcePools;
  readonly now?: () => Instant;
  readonly leaseDurationMs?: number;
  readonly workerCount?: number;
  readonly recoveryRetryDelayMs?: number;
  readonly renewIntervalMs?: number;
  readonly registry: TaskRegistry;
  readonly usageRepository?: UsageRepository;
}

function schedulerError(code: string, message: string): never {
  throw new AppError({ code, message, retryable: false });
}

export class Scheduler {
  readonly #runId: RunId;
  readonly #owner: string;
  readonly #workRepository: WorkRepository;
  readonly #executor: TaskExecutor;
  readonly #scope: RunScope;
  readonly #idFactory: RuntimeIdFactory;
  readonly #pools: ResourcePools;
  readonly #now: () => Instant;
  readonly #leaseDurationMs: number;
  readonly #workerCount: number;
  readonly #recovery: LeaseRecovery;
  readonly #budgetController: BudgetController | undefined;
  #stopped = false;

  constructor(options: SchedulerOptions) {
    if (!options.owner.trim()) schedulerError('SCHEDULER_OWNER_INVALID', 'owner 不能为空');
    const leaseDurationMs = options.leaseDurationMs ?? 30_000;
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1) {
      schedulerError('SCHEDULER_LEASE_INVALID', 'leaseDurationMs 必须是正安全整数');
    }
    const workerCount = options.workerCount ?? 1;
    if (!Number.isSafeInteger(workerCount) || workerCount < 1) {
      schedulerError('SCHEDULER_WORKER_COUNT_INVALID', 'workerCount 必须是正安全整数');
    }
    this.#runId = options.runId;
    this.#owner = options.owner;
    this.#workRepository = options.workRepository;
    this.#executor = options.executor;
    this.#scope = options.scope;
    this.#idFactory = options.idFactory;
    this.#pools = options.pools;
    this.#now = options.now ?? (() => new Date().toISOString() as Instant);
    this.#leaseDurationMs = leaseDurationMs;
    this.#workerCount = workerCount;
    this.#budgetController = options.usageRepository
      ? new BudgetController({
          runId: this.#runId,
          registry: options.registry,
          usageRepository: options.usageRepository,
        })
      : undefined;
    this.#recovery = new LeaseRecovery({
      runId: this.#runId,
      owner: this.#owner,
      workRepository: this.#workRepository,
      pools: this.#pools,
      idFactory: this.#idFactory,
      now: this.#now,
      leaseDurationMs: this.#leaseDurationMs,
      retryDelayMs: options.recoveryRetryDelayMs,
      renewIntervalMs: options.renewIntervalMs,
    });
    this.#scope.onStopClaiming('scheduler', () => {
      this.#stopped = true;
    });
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  async runOnce(): Promise<SchedulerRunResult> {
    if (this.#stopped || this.#scope.closing) {
      return Object.freeze({ disposition: 'idle', processed: 0 });
    }
    const now = this.#now();
    await this.#recovery.sweep(this.#scope.signal);
    await this.releaseReadyRetries(now);
    const claimed = await this.withSqliteWrite(() =>
      this.#workRepository.claimNext({
        runId: this.#runId,
        owner: this.#owner,
        attemptId: this.#idFactory.attemptId(),
        eventId: this.#idFactory.eventId(),
        now,
        leaseUntil: addMilliseconds(now, this.#leaseDurationMs),
        blockedTaskKinds: this.#budgetController?.blockedTaskKinds(),
      }),
    );
    if (!claimed) return Object.freeze({ disposition: 'idle', processed: 0 });

    const taskController = new AbortController();
    const forwardAbort = () => taskController.abort(this.#scope.signal.reason);
    if (this.#scope.signal.aborted) forwardAbort();
    else this.#scope.signal.addEventListener('abort', forwardAbort, { once: true });
    const heartbeat = this.#recovery.startHeartbeat(claimed, taskController.signal, (error) => {
      taskController.abort(error);
    });
    try {
      const result = await this.#scope.run(`work:${claimed.workId}`, () =>
        this.#executor.execute(claimed, taskController.signal),
      );
      return Object.freeze({ ...result, processed: 1 });
    } finally {
      heartbeat.stop();
      this.#scope.signal.removeEventListener('abort', forwardAbort);
    }
  }

  async runUntilIdle(): Promise<SchedulerRunResult> {
    let processed = 0;
    let last: TaskExecutionOutcome | undefined;
    while (!this.#stopped) {
      const result = await this.runOnce();
      processed += result.processed;
      if (result.disposition === 'idle') {
        return Object.freeze({ disposition: 'idle', processed });
      }
      last = result;
      if (this.#workerCount > 1) {
        const workers = Array.from({ length: this.#workerCount - 1 }, () => this.runOnce());
        const results = await Promise.all(workers);
        for (const workerResult of results) {
          processed += workerResult.processed;
          if (workerResult.disposition !== 'idle') last = workerResult;
        }
      }
    }
    return last
      ? Object.freeze({ ...last, processed })
      : Object.freeze({ disposition: 'idle', processed });
  }

  private async releaseReadyRetries(now: Instant): Promise<void> {
    for (const retry of this.#workRepository.listReadyRetries({ runId: this.#runId, now })) {
      try {
        await this.withSqliteWrite(() =>
          this.#workRepository.releaseRetry({
            workId: retry.workId,
            eventId: this.#idFactory.eventId(),
            now,
          }),
        );
      } catch (cause) {
        if (isAppError(cause) && (cause.code === 'WORK_INVALID_TRANSITION' || cause.code === 'WORK_NOT_READY')) {
          continue;
        }
        throw cause;
      }
    }
  }

  private async withSqliteWrite<Result>(operation: () => Result): Promise<Result> {
    const lease = await this.#pools.acquire('sqlite-write');
    try {
      return operation();
    } finally {
      lease.release();
    }
  }
}
