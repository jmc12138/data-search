import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { instant } from '../../src/domain/ids.js';
import { BrowserPool } from '../../src/infrastructure/web/browser-pool.js';
import { BrowserFetchAdapter } from '../../src/modules/web/browser-fetch.js';
import { resourceFromSource } from '../../src/modules/web/source.js';

const hasChromium = existsSync(chromium.executablePath());

describe.skipIf(!hasChromium)('Playwright browser smoke', () => {
  it('在真实 Chromium 中执行脚本、读取 DOM 并生成受限截图', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html>
        <html><head><title>fixture</title></head>
        <body><main id="result">initial</main>
        <script>document.querySelector('#result').textContent = 'rendered-by-browser';</script>
        </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/fixture`;
    const pool = new BrowserPool({
      maxContexts: 1,
      maxQueue: 1,
      launchOptions: { args: ['--no-sandbox'] },
    });
    try {
      const adapter = new BrowserFetchAdapter(pool, {
        timeoutMs: 10_000,
        networkIdleTimeoutMs: 1_000,
        waitMs: 0,
        maxResponseBytes: 64 * 1024,
        maxDomBytes: 64 * 1024,
        maxScreenshotBytes: 1024 * 1024,
        viewport: { width: 640, height: 480 },
        captureScreenshot: true,
      });
      const resource = resourceFromSource({
        kind: 'seed',
        key: 'playwright-smoke',
        url,
        discoveredAt: instant('2026-07-23T00:00:00.000Z'),
      });

      const result = await adapter.fetch(resource, new AbortController().signal);

      expect(result.body.toString('utf8')).toContain('rendered-by-browser');
      expect(result.screenshotByteLength).toBeGreaterThan(0);
      expect(result.finalUrl).toBe(url);
      expect(pool.stats()).toMatchObject({ active: 0, queued: 0 });
    } finally {
      await pool.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 20_000);
});
