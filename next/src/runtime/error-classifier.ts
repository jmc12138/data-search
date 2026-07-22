import { AppError, isAppError } from '../domain/errors.js';
import type { Instant } from '../domain/ids.js';

export type ErrorCategory =
  | 'application'
  | 'rate-limit'
  | 'server'
  | 'client'
  | 'timeout'
  | 'database-busy'
  | 'invalid-response'
  | 'cancelled'
  | 'unknown';

export interface ClassifiedError {
  readonly category: ErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
}

export class HttpResponseError extends Error {
  readonly statusCode: number;
  readonly retryAfter: string | null;

  constructor(options: Readonly<{
    statusCode: number;
    retryAfter?: string | null;
    message?: string;
    cause?: unknown;
  }>) {
    if (!Number.isSafeInteger(options.statusCode) || options.statusCode < 100 || options.statusCode > 599) {
      throw new AppError({
        code: 'HTTP_STATUS_INVALID',
        message: `无效 HTTP status: ${options.statusCode}`,
        retryable: false,
      });
    }
    super(
      options.message?.trim() || `HTTP ${options.statusCode}`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'HttpResponseError';
    this.statusCode = options.statusCode;
    this.retryAfter = options.retryAfter ?? null;
  }
}

export class ProviderResponseValidationError extends Error {
  readonly provider: string;

  constructor(provider: string, cause?: unknown) {
    if (!provider.trim()) {
      throw new AppError({
        code: 'PROVIDER_NAME_INVALID',
        message: 'provider 不能为空',
        retryable: false,
      });
    }
    super(
      `${provider} 响应不符合 schema`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'ProviderResponseValidationError';
    this.provider = provider;
  }
}

function classified(input: ClassifiedError): ClassifiedError {
  return Object.freeze(input);
}

function record(error: unknown): Readonly<Record<string, unknown>> | null {
  return error !== null && typeof error === 'object'
    ? (error as Readonly<Record<string, unknown>>)
    : null;
}

function errorMessage(error: unknown, fallback: string): string {
  const candidate = error instanceof Error ? error.message : record(error)?.message;
  return typeof candidate === 'string' && candidate.trim()
    ? candidate.slice(0, 1000)
    : fallback;
}

function errorCode(error: unknown): string | null {
  const code = record(error)?.code;
  return typeof code === 'string' && code.trim() ? code : null;
}

function retryAfterMilliseconds(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

export function parseRetryAfter(value: string | null | undefined, now: Instant): number | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const milliseconds = Number(text) * 1000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : null;
  }
  const retryAt = Date.parse(text);
  const nowAt = Date.parse(now);
  if (!Number.isFinite(retryAt) || !Number.isFinite(nowAt)) return null;
  const milliseconds = Math.max(0, retryAt - nowAt);
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

function httpStatus(error: unknown): number | null {
  if (error instanceof HttpResponseError) return error.statusCode;
  const candidate = record(error)?.statusCode ?? record(error)?.status;
  return Number.isSafeInteger(candidate) && (candidate as number) >= 100 && (candidate as number) <= 599
    ? (candidate as number)
    : null;
}

function headerRetryAfter(error: unknown, now: Instant): number | null {
  if (error instanceof HttpResponseError) return parseRetryAfter(error.retryAfter, now);
  const candidate = record(error);
  const milliseconds = retryAfterMilliseconds(candidate?.retryAfterMs);
  if (milliseconds !== null) return milliseconds;
  if (typeof candidate?.retryAfter === 'string') return parseRetryAfter(candidate.retryAfter, now);
  const headers = record(candidate?.headers);
  if (typeof headers?.get === 'function') {
    try {
      const value = headers.get.call(candidate?.headers, 'retry-after') as unknown;
      return typeof value === 'string' ? parseRetryAfter(value, now) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isTimeout(error: unknown): boolean {
  const name = record(error)?.name;
  const code = errorCode(error);
  return (
    name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  );
}

export function classifyError(
  error: unknown,
  options: Readonly<{ now: Instant }>,
): ClassifiedError {
  if (isAppError(error)) {
    return classified({
      category: 'application',
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      retryAfterMs: retryAfterMilliseconds(error.details?.retryAfterMs),
    });
  }
  if (error instanceof ProviderResponseValidationError || record(error)?.name === 'ZodError') {
    return classified({
      category: 'invalid-response',
      code: 'PROVIDER_RESPONSE_INVALID',
      message: errorMessage(error, 'provider 响应不符合 schema'),
      retryable: false,
      retryAfterMs: null,
    });
  }
  if (isTimeout(error)) {
    return classified({
      category: 'timeout',
      code: 'OPERATION_TIMEOUT',
      message: errorMessage(error, '操作超时'),
      retryable: true,
      retryAfterMs: null,
    });
  }
  const code = errorCode(error);
  if (code === 'SQLITE_BUSY' || code?.startsWith('SQLITE_BUSY_')) {
    return classified({
      category: 'database-busy',
      code: 'SQLITE_BUSY',
      message: errorMessage(error, 'SQLite busy'),
      retryable: true,
      retryAfterMs: null,
    });
  }
  const status = httpStatus(error);
  if (status !== null) {
    const retryAfterMs = headerRetryAfter(error, options.now);
    if (status === 429) {
      return classified({
        category: 'rate-limit',
        code: 'HTTP_RATE_LIMITED',
        message: errorMessage(error, `HTTP ${status}`),
        retryable: true,
        retryAfterMs,
      });
    }
    if (status === 408) {
      return classified({
        category: 'timeout',
        code: 'HTTP_REQUEST_TIMEOUT',
        message: errorMessage(error, `HTTP ${status}`),
        retryable: true,
        retryAfterMs,
      });
    }
    if (status >= 500) {
      return classified({
        category: 'server',
        code: 'HTTP_SERVER_ERROR',
        message: errorMessage(error, `HTTP ${status}`),
        retryable: true,
        retryAfterMs,
      });
    }
    return classified({
      category: 'client',
      code: 'HTTP_CLIENT_ERROR',
      message: errorMessage(error, `HTTP ${status}`),
      retryable: false,
      retryAfterMs: null,
    });
  }
  if (record(error)?.name === 'AbortError') {
    return classified({
      category: 'cancelled',
      code: 'OPERATION_ABORTED',
      message: errorMessage(error, '操作已取消'),
      retryable: false,
      retryAfterMs: null,
    });
  }
  return classified({
    category: 'unknown',
    code: 'UNEXPECTED_ERROR',
    message: errorMessage(error, '未知错误'),
    retryable: false,
    retryAfterMs: null,
  });
}
