import { AppError } from '../domain/errors.js';
import {
  cleanupFailureError,
  runCleanupHooks,
  type CleanupAction,
  type Disposable,
  type NamedCleanup,
} from './disposable.js';

export type ChildOperation<Result> = (signal: AbortSignal) => Result | Promise<Result>;

function scopeError(code: string, message: string): never {
  throw new AppError({ code, message, retryable: false });
}

function validateName(name: string, field: string): void {
  if (!name.trim()) scopeError('RUN_SCOPE_NAME_INVALID', `${field} name 不能为空`);
}

export class RunScope {
  readonly #abortController = new AbortController();
  readonly #stopHooks: NamedCleanup[] = [];
  readonly #flushHooks: NamedCleanup[] = [];
  readonly #disposables: NamedCleanup[] = [];
  readonly #children = new Map<Promise<unknown>, string>();
  readonly #hookNames = new Set<string>();
  #closing = false;
  #shutdownPromise: Promise<void> | undefined;

  get signal(): AbortSignal {
    return this.#abortController.signal;
  }

  get closing(): boolean {
    return this.#closing;
  }

  get activeChildren(): number {
    return this.#children.size;
  }

  onStopClaiming(name: string, action: CleanupAction): void {
    this.registerHook('stop-claiming', this.#stopHooks, name, action);
  }

  onFlush(name: string, action: CleanupAction): void {
    this.registerHook('flush', this.#flushHooks, name, action);
  }

  use<T extends Disposable>(name: string, disposable: T): T {
    this.assertOpen();
    validateName(name, 'disposable');
    if (typeof disposable?.dispose !== 'function') {
      scopeError('RUN_SCOPE_DISPOSABLE_INVALID', `${name} 缺少 dispose()`);
    }
    this.registerName('dispose', name);
    this.#disposables.push(
      Object.freeze({ name, run: () => disposable.dispose() }),
    );
    return disposable;
  }

  async run<Result>(name: string, operation: ChildOperation<Result>): Promise<Result> {
    this.assertOpen();
    validateName(name, 'child');
    if (typeof operation !== 'function') {
      scopeError('RUN_SCOPE_CHILD_INVALID', `${name} 缺少 child operation`);
    }
    const child = Promise.resolve().then(() => operation(this.signal));
    this.#children.set(child, name);
    void child.finally(() => this.#children.delete(child)).catch(() => undefined);
    return child;
  }

  shutdown(reason: string): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    validateName(reason, 'shutdown reason');
    this.#closing = true;
    this.#shutdownPromise = this.performShutdown(reason);
    return this.#shutdownPromise;
  }

  private assertOpen(): void {
    if (this.#closing) scopeError('RUN_SCOPE_CLOSING', 'RunScope 已开始关闭');
  }

  private registerName(phase: string, name: string): void {
    const key = `${phase}:${name}`;
    if (this.#hookNames.has(key)) {
      scopeError('RUN_SCOPE_HOOK_DUPLICATE', `cleanup hook 重复: ${phase}/${name}`);
    }
    this.#hookNames.add(key);
  }

  private registerHook(
    phase: 'stop-claiming' | 'flush',
    target: NamedCleanup[],
    name: string,
    action: CleanupAction,
  ): void {
    this.assertOpen();
    validateName(name, 'cleanup');
    if (typeof action !== 'function') {
      scopeError('RUN_SCOPE_HOOK_INVALID', `${name} cleanup action 无效`);
    }
    this.registerName(phase, name);
    target.push(Object.freeze({ name, run: action }));
  }

  private async performShutdown(reason: string): Promise<void> {
    const failures = [] as Array<Awaited<ReturnType<typeof runCleanupHooks>>[number]>;
    failures.push(...(await runCleanupHooks('stop-claiming', this.#stopHooks)));

    this.#abortController.abort(reason);
    await Promise.allSettled([...this.#children.keys()]);

    failures.push(...(await runCleanupHooks('flush', this.#flushHooks)));
    failures.push(...(await runCleanupHooks('dispose', this.#disposables, true)));
    if (failures.length > 0) throw cleanupFailureError(failures);
  }
}
