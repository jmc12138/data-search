import type { BrowserContextOptions, Page, Response } from 'playwright';
import type { Resource } from '../../domain/resources.js';
import { AppError } from '../../domain/errors.js';
import type { BrowserContextProvider } from '../../infrastructure/web/browser-pool.js';
import { HttpResponseError } from '../../runtime/error-classifier.js';

export interface BrowserFetchResult {
  readonly status: number;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly mediaType: string;
  readonly body: Buffer;
  readonly byteLength: number;
  readonly responseByteLength: number;
  readonly screenshot: Buffer | null;
  readonly screenshotByteLength: number | null;
  readonly screenshotSkippedReason: string | null;
}

export interface BrowserFetchOptions {
  readonly timeoutMs: number;
  readonly networkIdleTimeoutMs: number;
  readonly waitMs: number;
  readonly maxResponseBytes: number;
  readonly maxDomBytes: number;
  readonly maxScreenshotBytes: number;
  readonly viewport: Readonly<{ width: number; height: number }>;
  readonly userAgent?: string;
  readonly locale?: string;
  readonly captureScreenshot?: boolean;
}

export interface FetchAdapter<StaticResult> {
  fetch(resource: Resource, signal: AbortSignal): Promise<StaticResult>;
}

export interface BrowserFallbackPolicy<StaticResult> {
  shouldRender(input: Readonly<{ result?: StaticResult; error?: unknown }>): boolean;
}

const TEXT_MEDIA_TYPES = /^(?:text\/|application\/(?:json|xml|javascript|xhtml\+xml))/i;

class BrowserFetchTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';

  constructor() {
    super('浏览器渲染超时');
    this.name = 'TimeoutError';
  }
}

function fetchError(code: string, message: string, cause?: unknown): AppError {
  return new AppError({ code, message, retryable: false, cause });
}

function validatePositive(value: number, field: string, allowZero = false): void {
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value < 1)) {
    throw fetchError('BROWSER_FETCH_CONFIG_INVALID', `${field} 必须是${allowZero ? '非负' : '正'}安全整数`);
  }
}

function validateViewport(viewport: Readonly<{ width: number; height: number }>): void {
  validatePositive(viewport.width, 'viewport.width');
  validatePositive(viewport.height, 'viewport.height');
  if (viewport.width > 4096 || viewport.height > 4096) {
    throw fetchError('BROWSER_FETCH_CONFIG_INVALID', 'viewport 不能超过 4096px');
  }
}

function resourceUrl(resource: Resource): string {
  if (resource.kind !== 'url') {
    throw fetchError('BROWSER_RESOURCE_KIND_UNSUPPORTED', `browser fetch 不支持 resource kind: ${resource.kind}`);
  }
  let url: URL;
  try {
    url = new URL(resource.locator.url);
  } catch (cause) {
    throw fetchError('BROWSER_URL_INVALID', `URL 无效: ${resource.locator.url}`, cause);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw fetchError('BROWSER_URL_PROTOCOL_INVALID', `URL scheme 不支持: ${url.protocol}`);
  }
  return url.toString();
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

function header(response: Response, name: string): string | null {
  const headers = response.headers();
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1] ?? null;
}

function contentType(response: Response): string {
  return header(response, 'content-type') ?? '';
}

function mediaType(contentTypeValue: string): string {
  return contentTypeValue.split(';', 1)[0]?.trim().toLowerCase() || 'text/html';
}

function responseSize(body: Buffer, maxBytes: number): void {
  if (body.byteLength > maxBytes) {
    throw fetchError('BROWSER_RESPONSE_TOO_LARGE', `主响应超过 ${maxBytes} bytes`);
  }
}

function contextOptions(options: BrowserFetchOptions): BrowserContextOptions {
  return {
    viewport: { ...options.viewport },
    userAgent: options.userAgent ?? 'DataSearchBot/0.1',
    locale: options.locale ?? 'en-US',
  };
}

export class BrowserFetchAdapter {
  readonly #pool: BrowserContextProvider;
  readonly #options: BrowserFetchOptions;

  constructor(pool: BrowserContextProvider, options: BrowserFetchOptions) {
    validatePositive(options.timeoutMs, 'timeoutMs');
    validatePositive(options.networkIdleTimeoutMs, 'networkIdleTimeoutMs', true);
    validatePositive(options.waitMs, 'waitMs', true);
    validatePositive(options.maxResponseBytes, 'maxResponseBytes');
    validatePositive(options.maxDomBytes, 'maxDomBytes');
    validatePositive(options.maxScreenshotBytes, 'maxScreenshotBytes');
    validateViewport(options.viewport);
    this.#pool = pool;
    this.#options = Object.freeze({
      ...options,
      viewport: Object.freeze({ ...options.viewport }),
    });
  }

  async fetch(resource: Resource, signal: AbortSignal): Promise<BrowserFetchResult> {
    const url = resourceUrl(resource);
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    if (signal.aborted) forwardAbort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new BrowserFetchTimeoutError()), this.#options.timeoutMs);
    let page: Page | null = null;
    let pageClosePromise: Promise<void> | null = null;
    let lease: Awaited<ReturnType<BrowserContextProvider['acquire']>> | null = null;
    const closePage = async (): Promise<void> => {
      if (!page) return;
      if (!pageClosePromise) pageClosePromise = page.close().catch(() => undefined);
      await pageClosePromise;
    };
    try {
      lease = await awaitWithAbort(
        this.#pool.acquire(controller.signal, contextOptions(this.#options)),
        controller.signal,
      );
      page = await awaitWithAbort(lease.context.newPage(), controller.signal, () => lease?.context.close());
      const response = await awaitWithAbort(
        page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.#options.timeoutMs }),
        controller.signal,
        closePage,
      );
      if (!response) throw fetchError('BROWSER_RESPONSE_MISSING', '浏览器未获得 HTTP 主响应');
      return await this.collect(page, response, controller.signal, closePage);
    } catch (cause) {
      if (controller.signal.reason instanceof BrowserFetchTimeoutError) {
        throw controller.signal.reason;
      }
      throw cause;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', forwardAbort);
      await closePage();
      await lease?.release().catch(() => undefined);
    }
  }

  private async collect(
    page: Page,
    response: Response,
    signal: AbortSignal,
    closePage: () => Promise<void>,
  ): Promise<BrowserFetchResult> {
    const status = response.status();
    if (status >= 400) {
      throw new HttpResponseError({ statusCode: status, retryAfter: header(response, 'retry-after') });
    }
    const responseBody = await awaitWithAbort(response.body(), signal, closePage);
    responseSize(responseBody, this.#options.maxResponseBytes);
    const type = contentType(response);
    const kind = mediaType(type);
    if (!TEXT_MEDIA_TYPES.test(kind)) {
      throw fetchError('BROWSER_CONTENT_TYPE_UNSUPPORTED', `browser 不处理 ${kind}`);
    }

    if (this.#options.networkIdleTimeoutMs > 0) {
      try {
        await awaitWithAbort(
          page.waitForLoadState('networkidle', { timeout: this.#options.networkIdleTimeoutMs }),
          signal,
          closePage,
        );
      } catch (cause) {
        if (signal.aborted) throw cause;
      }
    }
    if (this.#options.waitMs > 0) {
      await awaitWithAbort(page.waitForTimeout(this.#options.waitMs), signal, closePage);
    }

    const html = await awaitWithAbort(page.content(), signal, closePage);
    const body = Buffer.from(html, 'utf8');
    if (body.byteLength > this.#options.maxDomBytes) {
      throw fetchError('BROWSER_DOM_TOO_LARGE', `渲染 DOM 超过 ${this.#options.maxDomBytes} bytes`);
    }

    let screenshot: Buffer | null = null;
    let screenshotByteLength: number | null = null;
    let screenshotSkippedReason: string | null = null;
    if (this.#options.captureScreenshot !== false) {
      try {
        const captured = await awaitWithAbort(
          page.screenshot({ fullPage: false, type: 'jpeg', quality: 60 }),
          signal,
          closePage,
        );
        if (captured.byteLength > this.#options.maxScreenshotBytes) {
          screenshotSkippedReason = 'BROWSER_SCREENSHOT_TOO_LARGE';
        } else {
          screenshot = captured;
          screenshotByteLength = captured.byteLength;
        }
      } catch (cause) {
        if (signal.aborted) throw cause;
        screenshotSkippedReason = 'BROWSER_SCREENSHOT_FAILED';
      }
    }

    return Object.freeze({
      status,
      finalUrl: page.url(),
      contentType: type,
      mediaType: kind,
      body,
      byteLength: body.byteLength,
      responseByteLength: responseBody.byteLength,
      screenshot,
      screenshotByteLength,
      screenshotSkippedReason,
    });
  }
}

export class StaticThenBrowserFetchAdapter<StaticResult> {
  readonly #staticAdapter: FetchAdapter<StaticResult>;
  readonly #browserAdapter: BrowserFetchAdapter;
  readonly #policy: BrowserFallbackPolicy<StaticResult>;

  constructor(
    staticAdapter: FetchAdapter<StaticResult>,
    browserAdapter: BrowserFetchAdapter,
    policy: BrowserFallbackPolicy<StaticResult>,
  ) {
    this.#staticAdapter = staticAdapter;
    this.#browserAdapter = browserAdapter;
    this.#policy = policy;
  }

  async fetch(resource: Resource, signal: AbortSignal): Promise<StaticResult | BrowserFetchResult> {
    try {
      const result = await this.#staticAdapter.fetch(resource, signal);
      return this.#policy.shouldRender({ result })
        ? this.#browserAdapter.fetch(resource, signal)
        : result;
    } catch (error) {
      if (!this.#policy.shouldRender({ error })) throw error;
      return this.#browserAdapter.fetch(resource, signal);
    }
  }
}
