import type { RunId, EventId, Instant } from '../domain/ids.js';
import { addMilliseconds } from '../domain/ids.js';
import type { WorkRecord, WorkRepository } from '../application/ports/work-repository.js';
import { AppError } from '../domain/errors.js';
import { ResourcePools } from './resource-pools.js';

export interface RecoveryIdFactory {
  eventId(): EventId;
}

export interface LeaseRecoveryOptions {
  readonly runId: RunId;
  readonly owner: string;
  readonly workRepository: WorkRepository;
  readonly pools: ResourcePools;
  readonly idFactory: RecoveryIdFactory;
  readonly now?: () => Instant;
  readonly leaseDurationMs: number;
  readonly retryDelayMs?: number;
  readonly renewIntervalMs?: number;
}

export interface RecoverySweepResult {
  readonly scanned: number;
  readonly recovered: number;
}

export interface LeaseHeartbeat {
  stop(): void;
}

function recoveryError(code: string, message: string): never {
  throw new AppError({ code, message, retryable: false });
}

function validateDuration(value: number, field: string, allowZero = false): void {
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value < 1)) {
    recoveryError('LEASE_RECOVERY_CONFIG_INVALID', `${field} 必须是${allowZero ? '非负' : '正'}安全整数`);
  }
}

export class LeaseRecovery {
  readonly #runId: RunId;
  readonly #owner: string;
  readonly #workRepository: WorkRepository;
  readonly #pools: ResourcePools;
  readonly #idFactory: RecoveryIdFactory;
  readonly #now: () => Instant;
  readonly #leaseDurationMs: number;
  readonly #retryDelayMs: number;
  readonly #renewIntervalMs: number;

  constructor(options: LeaseRecoveryOptions) {
    if (!options.owner.trim()) recoveryError('LEASE_RECOVERY_OWNER_INVALID', 'owner 不能为空');
    validateDuration(options.leaseDurationMs, 'leaseDurationMs');
    const retryDelayMs = options.retryDelayMs ?? 1_000;
    validateDuration(retryDelayMs, 'retryDelayMs');
    const renewIntervalMs = options.renewIntervalMs ?? Math.max(1, Math.floor(options.leaseDurationMs / 3));
    validateDuration(renewIntervalMs, 'renewIntervalMs');
    if (renewIntervalMs >= options.leaseDurationMs) {
      recoveryError('LEASE_RECOVERY_CONFIG_INVALID', 'renewIntervalMs 必须小于 leaseDurationMs');
    }
    this.#runId = options.runId;
    this.#owner = options.owner;
    this.#workRepository = options.workRepository;
    this.#pools = options.pools;
    this.#idFactory = options.idFactory;
    this.#now = options.now ?? (() => new Date().toISOString() as Instant);
    this.#leaseDurationMs = options.leaseDurationMs;
    this.#retryDelayMs = retryDelayMs;
    this.#renewIntervalMs = renewIntervalMs;
  }

  async renew(work: WorkRecord, signal?: AbortSignal): Promise<WorkRecord> {
    const now = this.#now();
    return this.withSqliteWrite(
      () =>
        this.#workRepository.renewLease({
          workId: work.workId,
          owner: this.#owner,
          eventId: this.#idFactory.eventId(),
          now,
          leaseUntil: addMilliseconds(now, this.#leaseDurationMs),
        }),
      signal,
    );
  }

  async sweep(signal?: AbortSignal): Promise<RecoverySweepResult> {
    const now = this.#now();
    const expired = this.#workRepository.listExpiredLeases({ runId: this.#runId, now });
    let recovered = 0;
    for (const work of expired) {
      const changed = await this.withSqliteWrite(
        () =>
          this.#workRepository.recoverExpiredLease({
            workId: work.workId,
            eventId: this.#idFactory.eventId(),
            now,
            nextAttemptAt: addMilliseconds(now, this.#retryDelayMs),
          }),
        signal,
      );
      if (changed) recovered++;
    }
    return Object.freeze({ scanned: expired.length, recovered });
  }

  startHeartbeat(
    work: WorkRecord,
    signal: AbortSignal,
    onError?: (error: unknown) => void,
  ): LeaseHeartbeat {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      signal.removeEventListener('abort', stop);
    };
    const tick = () => {
      if (stopped || signal.aborted) return;
      void this.renew(work, signal).catch((error) => {
        if (stopped || signal.aborted) return;
        stop();
        onError?.(error);
      });
    };
    if (signal.aborted) return Object.freeze({ stop });
    signal.addEventListener('abort', stop, { once: true });
    timer = setInterval(tick, this.#renewIntervalMs);
    return Object.freeze({ stop });
  }

  private async withSqliteWrite<Result>(operation: () => Result, signal?: AbortSignal): Promise<Result> {
    const lease = await this.#pools.acquire('sqlite-write', signal);
    try {
      return operation();
    } finally {
      lease.release();
    }
  }
}
