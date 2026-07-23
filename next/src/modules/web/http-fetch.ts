import { TextDecoder } from 'node:util';
import type { Dispatcher } from 'undici';
import type { Resource } from '../../domain/resources.js';
import { AppError } from '../../domain/errors.js';
import { HttpResponseError } from '../../runtime/error-classifier.js';

export interface HttpFetchResult {
  readonly status: number;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly mediaType: string;
  readonly body: Buffer;
  readonly text: string | null;
  readonly byteLength: number;
}

export interface HttpFetchOptions {
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly maxRedirects: number;
  readonly userAgent?: string;
  readonly dispatcher?: Dispatcher;
  readonly fetch?: FetchImplementation;
}

export type FetchImplementation = (
  input: string,
  init?: RequestInit & { readonly dispatcher?: Dispatcher },
) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TEXT_MEDIA_TYPES = /^(?:text\/|application\/(?:json|xml|javascript|xhtml\+xml))/i;

class FetchTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';

  constructor() {
    super('HTTP fetch 超时');
    this.name = 'TimeoutError';
  }
}

function fetchError(code: string, message: string, cause?: unknown): AppError {
  return new AppError({ code, message, retryable: false, cause });
}

function validatePositive(value: number, field: string, allowZero = false): void {
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value < 1)) {
    throw fetchError('HTTP_FETCH_CONFIG_INVALID', `${field} 必须是${allowZero ? '非负' : '正'}安全整数`);
  }
}

function resourceUrl(resource: Resource): string {
  if (resource.kind !== 'url') {
    throw fetchError('HTTP_RESOURCE_KIND_UNSUPPORTED', `HTTP fetch 不支持 resource kind: ${resource.kind}`);
  }
  return resource.locator.url;
}

function validateHttpUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (cause) {
    throw fetchError('HTTP_URL_INVALID', `URL 无效: ${raw}`, cause);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw fetchError('HTTP_URL_PROTOCOL_INVALID', `URL scheme 不支持: ${url.protocol}`);
  }
  return url.toString();
}

function decodeBody(body: Buffer, contentType: string): string {
  const headerCharset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  const sniffedCharset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(
    body.subarray(0, 4096).toString('latin1'),
  )?.[1];
  const charset = (headerCharset ?? sniffedCharset ?? 'utf-8').toLowerCase();
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString('utf8');
  }
}

async function readBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  throwIfAborted(signal);
  if (!response.body) {
    const body = Buffer.from(await awaitWithAbort(response.arrayBuffer(), signal));
    if (body.byteLength > maxBytes) {
      throw fetchError('HTTP_RESPONSE_TOO_LARGE', `响应超过 ${maxBytes} bytes`);
    }
    return body;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await awaitWithAbort(reader.read(), signal, () => reader.cancel());
      if (done) return Buffer.concat(chunks);
      const chunk = Buffer.from(value);
      if (total + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw fetchError('HTTP_RESPONSE_TOO_LARGE', `响应超过 ${maxBytes} bytes`);
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('操作已取消', 'AbortError');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

async function awaitWithAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  onAbort?: () => void | Promise<void>,
): Promise<T> {
  throwIfAborted(signal);
  let onAbortHandler: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbortHandler = () => {
      reject(abortReason(signal));
      void Promise.resolve(onAbort?.()).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbortHandler, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbortHandler) signal.removeEventListener('abort', onAbortHandler);
  }
}

export class HttpFetchAdapter {
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #maxRedirects: number;
  readonly #userAgent: string;
  readonly #fetch: FetchImplementation;
  readonly #dispatcher: Dispatcher | undefined;

  constructor(options: HttpFetchOptions) {
    validatePositive(options.timeoutMs, 'timeoutMs');
    validatePositive(options.maxBytes, 'maxBytes');
    validatePositive(options.maxRedirects, 'maxRedirects', true);
    this.#timeoutMs = options.timeoutMs;
    this.#maxBytes = options.maxBytes;
    this.#maxRedirects = options.maxRedirects;
    this.#userAgent = options.userAgent ?? 'DataSearchBot/0.1';
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#dispatcher = options.dispatcher;
  }

  async fetch(resource: Resource, signal: AbortSignal): Promise<HttpFetchResult> {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    if (signal.aborted) forwardAbort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new FetchTimeoutError()), this.#timeoutMs);
    try {
      let currentUrl = validateHttpUrl(resourceUrl(resource));
      let redirects = 0;
      while (true) {
        const response = await this.request(currentUrl, controller.signal);
        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get('location');
          await response.body?.cancel().catch(() => undefined);
          if (!location) throw fetchError('HTTP_REDIRECT_LOCATION_MISSING', '重定向缺少 Location');
          if (redirects >= this.#maxRedirects) {
            throw fetchError('HTTP_REDIRECT_LIMIT', `重定向超过 ${this.#maxRedirects} 次`);
          }
          currentUrl = validateHttpUrl(new URL(location, currentUrl).toString());
          redirects++;
          continue;
        }
        if (response.status >= 400) {
          const retryAfter = response.headers.get('retry-after');
          await response.body?.cancel().catch(() => undefined);
          throw new HttpResponseError({ statusCode: response.status, retryAfter });
        }
        const contentType = response.headers.get('content-type') ?? '';
        const body = await readBody(response, this.#maxBytes, controller.signal);
        const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream';
        return Object.freeze({
          status: response.status,
          finalUrl: currentUrl,
          contentType,
          mediaType,
          body,
          text: TEXT_MEDIA_TYPES.test(mediaType) ? decodeBody(body, contentType) : null,
          byteLength: body.byteLength,
        });
      }
    } catch (cause) {
      if (controller.signal.reason instanceof FetchTimeoutError) throw controller.signal.reason;
      throw cause;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', forwardAbort);
    }
  }

  private async request(url: string, signal: AbortSignal): Promise<Response> {
    return this.#fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        'user-agent': this.#userAgent,
        accept: 'text/html,application/xhtml+xml,application/xml,application/pdf,text/plain,*/*;q=0.8',
      },
      ...(this.#dispatcher ? { dispatcher: this.#dispatcher } : {}),
    });
  }
}
