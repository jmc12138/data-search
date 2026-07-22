import {
  RESOURCE_CLASSES,
  type ResourceClass,
} from '../application/modules.js';
import { AppError } from '../domain/errors.js';

export interface ResourcePoolConfig {
  readonly concurrency: number;
  readonly maxQueue: number;
}

export interface ResourcePoolStats extends ResourcePoolConfig {
  readonly resourceClass: ResourceClass;
  readonly active: number;
  readonly available: number;
  readonly queued: number;
  readonly closed: boolean;
}

export interface ResourceLease {
  readonly resourceClass: ResourceClass;
  release(): void;
}

interface Waiter {
  readonly signal: AbortSignal | undefined;
  readonly resolve: (lease: ResourceLease) => void;
  readonly reject: (error: AppError) => void;
  onAbort: () => void;
}

interface PoolState {
  readonly config: ResourcePoolConfig;
  readonly waiters: Waiter[];
  active: number;
}

function poolError(code: string, message: string, retryable = false): AppError {
  return new AppError({ code, message, retryable });
}

function validConfig(config: ResourcePoolConfig | undefined): config is ResourcePoolConfig {
  return (
    config !== undefined &&
    Number.isSafeInteger(config.concurrency) &&
    config.concurrency >= 1 &&
    Number.isSafeInteger(config.maxQueue) &&
    config.maxQueue >= 0
  );
}

export class ResourcePools {
  readonly #states = new Map<ResourceClass, PoolState>();
  #closed = false;

  constructor(configs: Readonly<Record<ResourceClass, ResourcePoolConfig>>) {
    const provided = Object.keys(configs);
    if (
      provided.length !== RESOURCE_CLASSES.length ||
      provided.some((resourceClass) => !RESOURCE_CLASSES.includes(resourceClass as ResourceClass))
    ) {
      throw poolError(
        'RESOURCE_POOL_CONFIG_INVALID',
        '必须为每个 ResourceClass 提供且只提供一个资源池配置',
      );
    }
    for (const resourceClass of RESOURCE_CLASSES) {
      const config = configs[resourceClass];
      if (!validConfig(config)) {
        throw poolError(
          'RESOURCE_POOL_CONFIG_INVALID',
          `${resourceClass} 的 concurrency 或 maxQueue 无效`,
        );
      }
      this.#states.set(resourceClass, {
        config: Object.freeze({ ...config }),
        active: 0,
        waiters: [],
      });
    }
  }

  async acquire(resourceClass: ResourceClass, signal?: AbortSignal): Promise<ResourceLease> {
    const state = this.requireState(resourceClass);
    if (this.#closed) throw poolError('RESOURCE_POOLS_CLOSED', '资源池已关闭');
    if (signal?.aborted) {
      throw poolError('RESOURCE_ACQUIRE_ABORTED', `${resourceClass} 获取已取消`);
    }
    if (state.active < state.config.concurrency) {
      state.active++;
      return this.createLease(resourceClass);
    }
    if (state.waiters.length >= state.config.maxQueue) {
      throw poolError(
        'RESOURCE_POOL_QUEUE_FULL',
        `${resourceClass} 等待队列已满`,
        true,
      );
    }

    return new Promise<ResourceLease>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        onAbort: () => undefined,
      };
      waiter.onAbort = () => {
        const index = state.waiters.indexOf(waiter);
        if (index < 0) return;
        state.waiters.splice(index, 1);
        signal?.removeEventListener('abort', waiter.onAbort);
        reject(poolError('RESOURCE_ACQUIRE_ABORTED', `${resourceClass} 获取已取消`));
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      state.waiters.push(waiter);
    });
  }

  stats(resourceClass: ResourceClass): ResourcePoolStats {
    const state = this.requireState(resourceClass);
    return Object.freeze({
      resourceClass,
      concurrency: state.config.concurrency,
      maxQueue: state.config.maxQueue,
      active: state.active,
      available: Math.max(0, state.config.concurrency - state.active),
      queued: state.waiters.length,
      closed: this.#closed,
    });
  }

  listStats(): readonly ResourcePoolStats[] {
    return Object.freeze(RESOURCE_CLASSES.map((resourceClass) => this.stats(resourceClass)));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const state of this.#states.values()) {
      for (const waiter of state.waiters.splice(0)) {
        waiter.signal?.removeEventListener('abort', waiter.onAbort);
        waiter.reject(poolError('RESOURCE_POOLS_CLOSED', '资源池已关闭'));
      }
    }
  }

  private requireState(resourceClass: ResourceClass): PoolState {
    const state = this.#states.get(resourceClass);
    if (!state) {
      throw poolError('RESOURCE_CLASS_UNKNOWN', `未知 ResourceClass: ${resourceClass}`);
    }
    return state;
  }

  private createLease(resourceClass: ResourceClass): ResourceLease {
    let released = false;
    return Object.freeze({
      resourceClass,
      release: () => {
        if (released) return;
        released = true;
        this.release(resourceClass);
      },
    });
  }

  private release(resourceClass: ResourceClass): void {
    const state = this.requireState(resourceClass);
    while (state.waiters.length > 0) {
      const waiter = state.waiters.shift();
      if (!waiter) break;
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(poolError('RESOURCE_ACQUIRE_ABORTED', `${resourceClass} 获取已取消`));
        continue;
      }
      waiter.resolve(this.createLease(resourceClass));
      return;
    }
    if (state.active < 1) {
      throw poolError('RESOURCE_POOL_STATE_CORRUPT', `${resourceClass} active 计数下溢`);
    }
    state.active--;
  }
}
