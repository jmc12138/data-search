import type { BrowserContext, Page, Response } from 'playwright';
import { describe, expect, it } from 'vitest';
import { instant, resourceId } from '../../src/domain/ids.js';
import type { BrowserContextProvider } from '../../src/infrastructure/web/browser-pool.js';
import {
  BrowserFetchAdapter,
  StaticThenBrowserFetchAdapter,
} from '../../src/modules/web/browser-fetch.js';

const T0 = instant('2026-07-23T00:00:00.000Z');
const RESOURCE = {
  schemaVersion: 1 as const,
  resourceId: resourceId('resource_01J00000000000000000000000'),
  kind: 'url' as const,
  canonicalKey: 'url:https://example.com/start',
  locator: { url: 'https://example.com/start' },
  discoveredAt: T0,
  source: { kind: 'seed', key: 'fixture:one' },
  metadata: {},
};

interface FakePageOptions {
  readonly html?: string;
  readonly responseBody?: Buffer;
  readonly screenshot?: Buffer | Error;
  readonly goto?: () => Promise<Response | null>;
  readonly timeoutMs?: number;
}

function adapterWithPage(options: FakePageOptions = {}) {
  let pageClosed = 0;
  let leaseReleased = 0;
  let capturedContextOptions: unknown;
  const response = {
    status: () => 200,
    headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
    body: async () => options.responseBody ?? Buffer.from('<html>source</html>'),
  } as unknown as Response;
  const page = {
    goto: options.goto ?? (async () => response),
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    content: async () => options.html ?? '<html><body>rendered</body></html>',
    screenshot: async () => {
      if (options.screenshot instanceof Error) throw options.screenshot;
      return options.screenshot ?? Buffer.from('jpeg');
    },
    url: () => 'https://example.com/final',
    close: async () => {
      pageClosed++;
    },
  } as unknown as Page;
  const provider: BrowserContextProvider = {
    async acquire(_signal, contextOptions) {
      capturedContextOptions = contextOptions;
      return {
        context: { newPage: async () => page } as unknown as BrowserContext,
        release: async () => {
          leaseReleased++;
        },
      };
    },
  };
  const adapter = new BrowserFetchAdapter(provider, {
    timeoutMs: options.timeoutMs ?? 1_000,
    networkIdleTimeoutMs: 10,
    waitMs: 0,
    maxResponseBytes: 1_024,
    maxDomBytes: 1_024,
    maxScreenshotBytes: 1_024,
    viewport: { width: 1280, height: 720 },
  });
  return {
    adapter,
    pageClosed: () => pageClosed,
    leaseReleased: () => leaseReleased,
    capturedContextOptions: () => capturedContextOptions,
  };
}

describe('BrowserFetchAdapter', () => {
  it('限定 context 配置并在成功后关闭 page 与 lease', async () => {
    const fake = adapterWithPage();

    const result = await fake.adapter.fetch(RESOURCE, new AbortController().signal);

    expect(result).toMatchObject({
      status: 200,
      finalUrl: 'https://example.com/final',
      mediaType: 'text/html',
      body: Buffer.from('<html><body>rendered</body></html>'),
      responseByteLength: Buffer.byteLength('<html>source</html>'),
      screenshot: Buffer.from('jpeg'),
    });
    expect(fake.capturedContextOptions()).toMatchObject({
      viewport: { width: 1280, height: 720 },
      userAgent: 'DataSearchBot/0.1',
    });
    expect(fake.pageClosed()).toBe(1);
    expect(fake.leaseReleased()).toBe(1);
  });

  it('拒绝过大主响应或 DOM，并跳过超过 cap 的截图', async () => {
    const oversizedResponse = adapterWithPage({ responseBody: Buffer.alloc(1_025) });
    await expect(oversizedResponse.adapter.fetch(RESOURCE, new AbortController().signal)).rejects.toMatchObject({
      code: 'BROWSER_RESPONSE_TOO_LARGE',
    });
    expect(oversizedResponse.leaseReleased()).toBe(1);

    const oversizedDom = adapterWithPage({ html: 'x'.repeat(1_025) });
    await expect(oversizedDom.adapter.fetch(RESOURCE, new AbortController().signal)).rejects.toMatchObject({
      code: 'BROWSER_DOM_TOO_LARGE',
    });
    expect(oversizedDom.leaseReleased()).toBe(1);

    const oversizedShot = adapterWithPage({ screenshot: Buffer.alloc(1_025) });
    const result = await oversizedShot.adapter.fetch(RESOURCE, new AbortController().signal);
    expect(result).toMatchObject({
      screenshot: null,
      screenshotByteLength: null,
      screenshotSkippedReason: 'BROWSER_SCREENSHOT_TOO_LARGE',
    });

    const failedShot = adapterWithPage({ screenshot: new Error('capture failed') });
    await expect(failedShot.adapter.fetch(RESOURCE, new AbortController().signal)).resolves.toMatchObject({
      screenshot: null,
      screenshotByteLength: null,
      screenshotSkippedReason: 'BROWSER_SCREENSHOT_FAILED',
    });
  });

  it('整体 timeout 会关闭 page，并可由显式策略从静态抓取降级', async () => {
    const timeout = adapterWithPage({
      goto: async () => new Promise<Response | null>(() => undefined),
      timeoutMs: 20,
    });
    await expect(timeout.adapter.fetch(RESOURCE, new AbortController().signal)).rejects.toMatchObject({
      name: 'TimeoutError',
      code: 'ETIMEDOUT',
    });
    expect(timeout.pageClosed()).toBe(1);
    expect(timeout.leaseReleased()).toBe(1);

    let staticCalls = 0;
    const browserTarget = adapterWithPage();
    const fallback = new StaticThenBrowserFetchAdapter(
      {
        async fetch() {
          staticCalls++;
          throw new Error('static body unavailable');
        },
      },
      browserTarget.adapter,
      { shouldRender: ({ error }) => error instanceof Error && error.message.includes('static') },
    );
    const result = await fallback.fetch(RESOURCE, new AbortController().signal);
    expect(staticCalls).toBe(1);
    expect(result.finalUrl).toBe('https://example.com/final');
  });
});
