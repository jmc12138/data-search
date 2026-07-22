import { AppError, type JsonValue } from '../domain/errors.js';

export type CleanupPhase = 'stop-claiming' | 'flush' | 'dispose';
export type CleanupAction = () => void | Promise<void>;

export interface NamedCleanup {
  readonly name: string;
  readonly run: CleanupAction;
}

export interface Disposable {
  dispose(): void | Promise<void>;
}

export interface CleanupFailure {
  readonly phase: CleanupPhase;
  readonly name: string;
  readonly error: unknown;
}

export async function runCleanupHooks(
  phase: CleanupPhase,
  hooks: readonly NamedCleanup[],
  reverse = false,
): Promise<readonly CleanupFailure[]> {
  const ordered = reverse ? [...hooks].reverse() : [...hooks];
  const failures: CleanupFailure[] = [];
  for (const hook of ordered) {
    try {
      await hook.run();
    } catch (error) {
      failures.push(Object.freeze({ phase, name: hook.name, error }));
    }
  }
  return Object.freeze(failures);
}

export function cleanupFailureError(failures: readonly CleanupFailure[]): AppError {
  const details: JsonValue = failures.map((failure) => ({
    phase: failure.phase,
    name: failure.name,
  }));
  return new AppError({
    code: 'RUN_SCOPE_SHUTDOWN_FAILED',
    message: `RunScope 关闭有 ${failures.length} 个 cleanup 失败`,
    retryable: false,
    details: { failures: details },
    cause: new AggregateError(
      failures.map((failure) => failure.error),
      'RunScope cleanup failures',
    ),
  });
}
