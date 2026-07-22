export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface AppErrorOptions {
  code: string;
  message: string;
  retryable: boolean;
  cause?: unknown;
  details?: Readonly<Record<string, JsonValue>>;
}

export class AppError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, JsonValue>>;

  constructor(options: AppErrorOptions) {
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(options.code)) {
      throw new Error(`无效错误 code: ${options.code}`);
    }
    if (!options.message.trim()) throw new Error('错误 message 不能为空');
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = options.code;
    this.retryable = options.retryable;
    this.details = options.details ? Object.freeze({ ...options.details }) : undefined;
  }

  toJSON(): {
    name: 'AppError';
    code: string;
    message: string;
    retryable: boolean;
    details?: Readonly<Record<string, JsonValue>>;
  } {
    return {
      name: 'AppError',
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
