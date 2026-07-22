import { describe, expect, it } from 'vitest';
import type { RetryPolicy } from '../../src/application/modules.js';
import { AppError } from '../../src/domain/errors.js';
import { instant } from '../../src/domain/ids.js';
import {
  HttpResponseError,
  ProviderResponseValidationError,
  classifyError,
  parseRetryAfter,
} from '../../src/runtime/error-classifier.js';
import { decideRetry } from '../../src/runtime/retry-policy.js';

const NOW = instant('2026-07-23T00:00:00.000Z');
const POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 100,
  maxDelayMs: 400,
  jitterRatio: 0,
};

describe('classifyError', () => {
  it('429 可重试并同时支持秒数和 HTTP-date Retry-After', () => {
    const seconds = classifyError(
      new HttpResponseError({ statusCode: 429, retryAfter: '3' }),
      { now: NOW },
    );
    const date = classifyError(
      new HttpResponseError({
        statusCode: 429,
        retryAfter: 'Thu, 23 Jul 2026 00:00:05 GMT',
      }),
      { now: NOW },
    );

    expect(seconds).toEqual({
      category: 'rate-limit',
      code: 'HTTP_RATE_LIMITED',
      message: 'HTTP 429',
      retryable: true,
      retryAfterMs: 3000,
    });
    expect(date.retryAfterMs).toBe(5000);
    expect(parseRetryAfter('invalid', NOW)).toBeNull();
  });

  it('5xx 和 timeout 可重试，普通 4xx 不重试', () => {
    expect(
      classifyError(new HttpResponseError({ statusCode: 503 }), { now: NOW }),
    ).toMatchObject({ category: 'server', code: 'HTTP_SERVER_ERROR', retryable: true });
    expect(
      classifyError(
        { name: 'TimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT', message: 'timed out' },
        { now: NOW },
      ),
    ).toEqual({
      category: 'timeout',
      code: 'OPERATION_TIMEOUT',
      message: 'timed out',
      retryable: true,
      retryAfterMs: null,
    });
    expect(
      classifyError(new HttpResponseError({ statusCode: 400 }), { now: NOW }),
    ).toMatchObject({ category: 'client', code: 'HTTP_CLIENT_ERROR', retryable: false });
  });

  it('SQLite busy 可重试，malformed provider response 不重试', () => {
    expect(
      classifyError(
        { name: 'SqliteError', code: 'SQLITE_BUSY', message: 'database is locked' },
        { now: NOW },
      ),
    ).toEqual({
      category: 'database-busy',
      code: 'SQLITE_BUSY',
      message: 'database is locked',
      retryable: true,
      retryAfterMs: null,
    });
    expect(
      classifyError(new ProviderResponseValidationError('tavily'), { now: NOW }),
    ).toEqual({
      category: 'invalid-response',
      code: 'PROVIDER_RESPONSE_INVALID',
      message: 'tavily 响应不符合 schema',
      retryable: false,
      retryAfterMs: null,
    });
  });

  it('AppError 保留稳定 code、retryability 和合法 retryAfterMs', () => {
    const classified = classifyError(
      new AppError({
        code: 'PROVIDER_OVERLOADED',
        message: 'provider overloaded',
        retryable: true,
        details: { retryAfterMs: 2500 },
      }),
      { now: NOW },
    );

    expect(classified).toEqual({
      category: 'application',
      code: 'PROVIDER_OVERLOADED',
      message: 'provider overloaded',
      retryable: true,
      retryAfterMs: 2500,
    });
  });

  it('主动 abort 和未知值默认不重试', () => {
    expect(
      classifyError({ name: 'AbortError', message: 'cancelled' }, { now: NOW }),
    ).toMatchObject({ category: 'cancelled', code: 'OPERATION_ABORTED', retryable: false });
    expect(classifyError('broken', { now: NOW })).toEqual({
      category: 'unknown',
      code: 'UNEXPECTED_ERROR',
      message: '未知错误',
      retryable: false,
      retryAfterMs: null,
    });
  });
});

describe('decideRetry', () => {
  const retryableError = classifyError(
    new HttpResponseError({ statusCode: 503 }),
    { now: NOW },
  );

  it('按失败 attempt 指数退避并在 maxDelayMs 封顶', () => {
    expect(
      decideRetry({ policy: POLICY, attemptCount: 1, error: retryableError, now: NOW, randomValue: 0.5 }),
    ).toEqual({
      kind: 'retry',
      delayMs: 100,
      nextAttemptAt: instant('2026-07-23T00:00:00.100Z'),
    });
    expect(
      decideRetry({ policy: POLICY, attemptCount: 2, error: retryableError, now: NOW, randomValue: 0.5 }),
    ).toMatchObject({ kind: 'retry', delayMs: 200 });
    expect(
      decideRetry({ policy: POLICY, attemptCount: 3, error: retryableError, now: NOW, randomValue: 0.5 }),
    ).toMatchObject({ kind: 'retry', delayMs: 400 });
  });

  it('jitter 可确定注入，且 Retry-After 不受 maxDelayMs 截断', () => {
    const jitterPolicy = { ...POLICY, jitterRatio: 0.2 };
    expect(
      decideRetry({
        policy: jitterPolicy,
        attemptCount: 1,
        error: retryableError,
        now: NOW,
        randomValue: 0,
      }),
    ).toMatchObject({ kind: 'retry', delayMs: 80 });

    const rateLimited = classifyError(
      new HttpResponseError({ statusCode: 429, retryAfter: '5' }),
      { now: NOW },
    );
    expect(
      decideRetry({
        policy: jitterPolicy,
        attemptCount: 1,
        error: rateLimited,
        now: NOW,
        randomValue: 0,
      }),
    ).toEqual({
      kind: 'retry',
      delayMs: 5000,
      nextAttemptAt: instant('2026-07-23T00:00:05.000Z'),
    });
  });

  it('非重试错误立即失败，达到最大尝试次数后停止', () => {
    const invalidResponse = classifyError(
      new ProviderResponseValidationError('deepseek'),
      { now: NOW },
    );
    expect(
      decideRetry({
        policy: POLICY,
        attemptCount: 1,
        error: invalidResponse,
        now: NOW,
        randomValue: 0.5,
      }),
    ).toEqual({ kind: 'fail', reason: 'non-retryable' });
    expect(
      decideRetry({
        policy: POLICY,
        attemptCount: 4,
        error: retryableError,
        now: NOW,
        randomValue: 0.5,
      }),
    ).toEqual({ kind: 'fail', reason: 'attempts-exhausted' });
  });

  it('拒绝无效 policy、attemptCount 和随机值', () => {
    expect(() =>
      decideRetry({
        policy: { ...POLICY, maxAttempts: 0 },
        attemptCount: 1,
        error: retryableError,
        now: NOW,
        randomValue: 0.5,
      }),
    ).toThrow(expect.objectContaining({ code: 'RETRY_POLICY_INVALID' }));
    expect(() =>
      decideRetry({
        policy: POLICY,
        attemptCount: 0,
        error: retryableError,
        now: NOW,
        randomValue: 0.5,
      }),
    ).toThrow(expect.objectContaining({ code: 'RETRY_ATTEMPT_INVALID' }));
    expect(() =>
      decideRetry({
        policy: POLICY,
        attemptCount: 1,
        error: retryableError,
        now: NOW,
        randomValue: 1,
      }),
    ).toThrow(expect.objectContaining({ code: 'RETRY_RANDOM_INVALID' }));
  });
});
