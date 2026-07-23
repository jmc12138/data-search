import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { instant, resourceId } from '../../src/domain/ids.js';
import { BrowserPool } from '../../src/infrastructure/web/browser-pool.js';
import { BrowserFetchAdapter } from '../../src/modules/web/browser-fetch.js';

const pools: BrowserPool[] = [];
const servers: ReturnType<typeof createServer>[] = [];
const T0 = instant('2026-07-23T00:00:00.000Z');

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

describe('BrowserFetchAdapter smoke', () => {
  it('用真实 Chromium 获取 JavaScript 渲染后的 DOM 和受限截图', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html>
        <html><body><main id="result">initial</main>
        <script>document.querySelector('#result').textContent = 'rendered by javascript';</script>
        </body></html>`);
    });
    servers.push(server);
    const port = await listen(server);
    const pool = new BrowserPool({
      maxContexts: 1,
      maxQueue: 0,
      launchOptions: { args: ['--no-sandbox'] },
    });
    pools.push(pool);
    const adapter = new BrowserFetchAdapter(pool, {
      timeoutMs: 10_000,
      networkIdleTimeoutMs: 1_000,
      waitMs: 0,
      maxResponseBytes: 128 * 1024,
      maxDomBytes: 128 * 1024,
      maxScreenshotBytes: 512 * 1024,
      viewport: { width: 800, height: 600 },
    });
    const resource = {
      schemaVersion: 1 as const,
      resourceId: resourceId('resource_01J00000000000000000000000'),
      kind: 'url' as const,
      canonicalKey: `url:http://127.0.0.1:${port}/fixture`,
      locator: { url: `http://127.0.0.1:${port}/fixture` },
      discoveredAt: T0,
      source: { kind: 'test-source', key: 'browser-smoke' },
      metadata: {},
    };

    const result = await adapter.fetch(resource, new AbortController().signal);

    expect(result.body.toString('utf8')).toContain('rendered by javascript');
    expect(result.screenshot).toBeInstanceOf(Buffer);
    expect(result.screenshotByteLength).toBeGreaterThan(0);
    expect(pool.stats()).toMatchObject({ active: 0, opening: 0, queued: 0 });
  });
});
