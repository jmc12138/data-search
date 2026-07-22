import type { RetryPolicy } from '../application/modules.js';
import { AppError } from '../domain/errors.js';
import { addMilliseconds, type Instant } from '../domain/ids.js';
import type { ClassifiedError } from './error-classifier.js';

export type RetryDecision =
  | Readonly<{
      kind: 'retry';
      delayMs: number;
      nextAttemptAt: Instant;
    }>
  | Readonly<{
      kind: 'fail';
      reason: 'non-retryable' | 'attempts-exhausted';
    }>;

export interface DecideRetryInput {
  readonly policy: RetryPolicy;
  readonly attemptCount: number;
  readonly error: ClassifiedError;
  readonly now: Instant;
  readonly randomValue: number;
}

function retryError(code: string, message: string): never {
  throw new AppError({ code, message, retryable: false });
}

function validatePolicy(policy: RetryPolicy): void {
  if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    retryError('RETRY_POLICY_INVALID', 'maxAttempts 必须是正安全整数');
  }
  if (!Number.isSafeInteger(policy.baseDelayMs) || policy.baseDelayMs < 0) {
    retryError('RETRY_POLICY_INVALID', 'baseDelayMs 必须是非负安全整数');
  }
  if (
    !Number.isSafeInteger(policy.maxDelayMs) ||
    policy.maxDelayMs < policy.baseDelayMs
  ) {
    retryError('RETRY_POLICY_INVALID', 'maxDelayMs 必须是不小于 baseDelayMs 的安全整数');
  }
  if (
    !Number.isFinite(policy.jitterRatio) ||
    policy.jitterRatio < 0 ||
    policy.jitterRatio > 1
  ) {
    retryError('RETRY_POLICY_INVALID', 'jitterRatio 必须位于 0 到 1');
  }
}

function exponentialDelay(policy: RetryPolicy, attemptCount: number): number {
  if (policy.baseDelayMs === 0) return 0;
  let delay = policy.baseDelayMs;
  for (let attempt = 1; attempt < attemptCount && delay < policy.maxDelayMs; attempt++) {
    delay = Math.min(policy.maxDelayMs, delay * 2);
  }
  return delay;
}

export function decideRetry(input: DecideRetryInput): RetryDecision {
  validatePolicy(input.policy);
  if (!Number.isSafeInteger(input.attemptCount) || input.attemptCount < 1) {
    retryError('RETRY_ATTEMPT_INVALID', 'attemptCount 必须是正安全整数');
  }
  if (!Number.isFinite(input.randomValue) || input.randomValue < 0 || input.randomValue >= 1) {
    retryError('RETRY_RANDOM_INVALID', 'randomValue 必须位于 [0, 1)');
  }
  if (
    input.error.retryAfterMs !== null &&
    (!Number.isSafeInteger(input.error.retryAfterMs) || input.error.retryAfterMs < 0)
  ) {
    retryError('RETRY_ERROR_INVALID', 'retryAfterMs 必须是非负安全整数或 null');
  }
  if (!input.error.retryable) {
    return Object.freeze({ kind: 'fail', reason: 'non-retryable' });
  }
  if (input.attemptCount >= input.policy.maxAttempts) {
    return Object.freeze({ kind: 'fail', reason: 'attempts-exhausted' });
  }

  const baseDelay = exponentialDelay(input.policy, input.attemptCount);
  const jitterFactor =
    1 - input.policy.jitterRatio + 2 * input.policy.jitterRatio * input.randomValue;
  const jitteredDelay = Math.min(input.policy.maxDelayMs, Math.round(baseDelay * jitterFactor));
  const delayMs = Math.max(1, jitteredDelay, input.error.retryAfterMs ?? 0);
  return Object.freeze({
    kind: 'retry',
    delayMs,
    nextAttemptAt: addMilliseconds(input.now, delayMs),
  });
}
