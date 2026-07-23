import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type LaunchOptions,
} from 'playwright';
import { AppError } from '../../domain/errors.js';

export interface BrowserContextLease {
  readonly context: BrowserContext;
  release(): Promise<void>;
}

export interface BrowserContextProvider {
  acquire(
    signal?: AbortSignal,
    contextOptions?: BrowserContextOptions,
  ): Promise<BrowserContextLease>;
}

export interface BrowserPoolOptions {
  readonly maxContexts: number;
  readonly maxQueue: number;
  readonly launchOptions?: LaunchOptions;
  readonly contextOptions?: BrowserContextOptions;
  readonly browserFactory?: () => Promise<Browser>;
}

export interface BrowserPoolStats {
  readonly maxContexts: number;
  readonly maxQueue: number;
  readonly active: number;
  readonly opening: number;
  readonly queued: number;
  readonly closed: boolean;
}

interface Waiter {
  readonly signal: AbortSignal | undefined;
  readonly contextOptions: BrowserContextOptions | undefined;
  readonly resolve: (lease: BrowserContextLease) => void;
  readonly reject: (error: AppError) => void;
  onAbort: () => void;
}

interface LeaseState {
  readonly context: BrowserContext;
  released: boolean;
}

function poolError(
  code: string,
  message: string,
  retryable = false,
  cause?: unknown,
): AppError {
  return new AppError({ code, message, retryable, cause });
}

function validateCount(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw poolError('BROWSER_POOL_CONFIG_INVALID', `${field} 必须是正安全整数`);
  }
}

function validateQueue(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw poolError('BROWSER_POOL_CONFIG_INVALID', 'maxQueue 必须是非负安全整数');
  }
}

function abortedError(): AppError {
  return poolError('BROWSER_POOL_ACQUIRE_ABORTED', 'browser context 获取已取消');
}

export class BrowserPool implements BrowserContextProvider {
  readonly #maxContexts: number;
  readonly #maxQueue: number;
  readonly #launchOptions: LaunchOptions;
  readonly #contextOptions: BrowserContextOptions;
  readonly #browserFactory: () => Promise<Browser>;
  readonly #waiters: Waiter[] = [];
  readonly #active = new Set<LeaseState>();
  readonly #operations = new Set<Promise<BrowserContextLease>>();
  #opening = 0;
  #browser: Browser | null = null;
  #launching: Promise<Browser> | null = null;
  #closed = false;
  #closePromise: Promise<void> | null = null;

  constructor(options: BrowserPoolOptions) {
    validateCount(options.maxContexts, 'maxContexts');
    validateQueue(options.maxQueue);
    this.#maxContexts = options.maxContexts;
    this.#maxQueue = options.maxQueue;
    this.#launchOptions = Object.freeze({ ...(options.launchOptions ?? {}) });
    this.#contextOptions = Object.freeze({ ...(options.contextOptions ?? {}) });
    this.#browserFactory = options.browserFactory ?? (() => chromium.launch({
      headless: true,
      ...this.#launchOptions,
    }));
  }

  async acquire(
    signal?: AbortSignal,
    contextOptions?: BrowserContextOptions,
  ): Promise<BrowserContextLease> {
    this.ensureOpen();
    if (signal?.aborted) throw abortedError();
    if (this.hasSlot()) return this.startOpen(signal, contextOptions);
    if (this.#waiters.length >= this.#maxQueue) {
      throw poolError('BROWSER_POOL_QUEUE_FULL', 'browser context 等待队列已满', true);
    }

    return new Promise<BrowserContextLease>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        contextOptions,
        resolve,
        reject,
        onAbort: () => undefined,
      };
      waiter.onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index < 0) return;
        this.#waiters.splice(index, 1);
        signal?.removeEventListener('abort', waiter.onAbort);
        reject(abortedError());
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  stats(): BrowserPoolStats {
    return Object.freeze({
      maxContexts: this.#maxContexts,
      maxQueue: this.#maxQueue,
      active: this.#active.size,
      opening: this.#opening,
      queued: this.#waiters.length,
      closed: this.#closed,
    });
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.reject(poolError('BROWSER_POOL_CLOSED', 'browser pool 已关闭'));
    }
    this.#closePromise = this.closeResources();
    return this.#closePromise;
  }

  private async closeResources(): Promise<void> {
    while (this.#operations.size > 0) {
      await Promise.allSettled([...this.#operations]);
    }
    while (this.#active.size > 0) {
      await Promise.allSettled([...this.#active].map((state) => this.release(state)));
    }
    const browser = this.#browser;
    this.#browser = null;
    await browser?.close().catch(() => undefined);
  }

  private ensureOpen(): void {
    if (this.#closed) throw poolError('BROWSER_POOL_CLOSED', 'browser pool 已关闭');
  }

  private hasSlot(): boolean {
    return this.#active.size + this.#opening < this.#maxContexts;
  }

  private startOpen(
    signal: AbortSignal | undefined,
    contextOptions: BrowserContextOptions | undefined,
  ): Promise<BrowserContextLease> {
    this.#opening++;
    const operation = this.openContext(signal, contextOptions);
    this.#operations.add(operation);
    void operation.then(() => {
      this.#operations.delete(operation);
    }, () => {
      this.#operations.delete(operation);
    });
    return operation;
  }

  private async openContext(
    signal: AbortSignal | undefined,
    contextOptions: BrowserContextOptions | undefined,
  ): Promise<BrowserContextLease> {
    try {
      const browser = await this.browser();
      if (this.#closed || signal?.aborted) {
        throw this.#closed ? poolError('BROWSER_POOL_CLOSED', 'browser pool 已关闭') : abortedError();
      }
      const context = await browser.newContext({
        ...this.#contextOptions,
        ...(contextOptions ?? {}),
      });
      if (this.#closed || signal?.aborted) {
        await context.close().catch(() => undefined);
        throw this.#closed ? poolError('BROWSER_POOL_CLOSED', 'browser pool 已关闭') : abortedError();
      }
      const state: LeaseState = { context, released: false };
      this.#active.add(state);
      return Object.freeze({
        context,
        release: () => this.release(state),
      });
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      throw poolError('BROWSER_CONTEXT_OPEN_FAILED', 'browser context 创建失败', false, cause);
    } finally {
      this.#opening--;
      this.drain();
    }
  }

  private async browser(): Promise<Browser> {
    if (this.#browser) return this.#browser;
    if (!this.#launching) {
      const launch = this.#browserFactory()
        .then(async (browser) => {
          if (this.#closed) {
            await browser.close().catch(() => undefined);
            throw poolError('BROWSER_POOL_CLOSED', 'browser pool 已关闭');
          }
          this.#browser = browser;
          return browser;
        })
        .catch((cause) => {
          if (cause instanceof AppError) throw cause;
          throw poolError('BROWSER_LAUNCH_FAILED', 'browser 启动失败', false, cause);
      });
      this.#launching = launch;
      void launch.then(() => {
        if (this.#launching === launch) this.#launching = null;
      }, () => {
        if (this.#launching === launch) this.#launching = null;
      });
    }
    return this.#launching;
  }

  private async release(state: LeaseState): Promise<void> {
    if (state.released) return;
    state.released = true;
    await state.context.close().catch(() => undefined);
    this.#active.delete(state);
    this.drain();
  }

  private drain(): void {
    while (!this.#closed && this.hasSlot() && this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      if (!waiter) break;
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(abortedError());
        continue;
      }
      this.startOpen(waiter.signal, waiter.contextOptions).then(waiter.resolve, waiter.reject);
    }
  }
}
