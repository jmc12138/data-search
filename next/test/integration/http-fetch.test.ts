import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { instant, resourceId } from '../../src/domain/ids.js';
import { HttpResponseError } from '../../src/runtime/error-classifier.js';
import { HttpFetchAdapter } from '../../src/modules/web/http-fetch.js';
import { FileArtifactStore } from '../../src/infrastructure/files/artifact-store.js';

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

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('HttpFetchAdapter', () => {
  it('跟随有限 redirect、读取 body 并解码 charset', async () => {
    const calls: string[] = [];
    const adapter = new HttpFetchAdapter({
      timeoutMs: 1_000,
      maxBytes: 1024,
      maxRedirects: 2,
      fetch: async (url) => {
        calls.push(url);
        if (url.endsWith('/start')) {
          return new Response(null, { status: 302, headers: { location: '/final' } });
        }
        return new Response(Buffer.from('标题\n正文', 'utf8'), {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      },
    });

    const result = await adapter.fetch(RESOURCE, new AbortController().signal);

    expect(calls).toEqual(['https://example.com/start', 'https://example.com/final']);
    expect(result).toMatchObject({
      status: 200,
      finalUrl: 'https://example.com/final',
      mediaType: 'text/plain',
      text: '标题\n正文',
      byteLength: Buffer.byteLength('标题\n正文'),
    });
  });

  it('遇到 429 保留 Retry-After，超过 byte cap 返回稳定错误', async () => {
    const limited = new HttpFetchAdapter({
      timeoutMs: 1_000,
      maxBytes: 1024,
      maxRedirects: 0,
      fetch: async () =>
        new Response('busy', { status: 429, headers: { 'retry-after': '2' } }),
    });
    await expect(limited.fetch(RESOURCE, new AbortController().signal)).rejects.toBeInstanceOf(
      HttpResponseError,
    );

    const capped = new HttpFetchAdapter({
      timeoutMs: 1_000,
      maxBytes: 3,
      maxRedirects: 0,
      fetch: async () => new Response('1234', { status: 200 }),
    });
    await expect(capped.fetch(RESOURCE, new AbortController().signal)).rejects.toMatchObject({
      code: 'HTTP_RESPONSE_TOO_LARGE',
      retryable: false,
    });
  });

  it('timeout 覆盖流式 body，并主动取消未完成读取', async () => {
    let cancelled = false;
    const adapter = new HttpFetchAdapter({
      timeoutMs: 20,
      maxBytes: 1024,
      maxRedirects: 0,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => undefined);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/plain' } },
        ),
    });

    await expect(adapter.fetch(RESOURCE, new AbortController().signal)).rejects.toMatchObject({
      name: 'TimeoutError',
      code: 'ETIMEDOUT',
    });
    expect(cancelled).toBe(true);
  });
});

describe('FileArtifactStore', () => {
  it('按 sha256 content hash 原子写入、重复 put 幂等并可读回', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'data-search-next-artifacts-'));
    directories.push(directory);
    const store = new FileArtifactStore({ rootDir: directory, maxBytes: 1024 });
    const first = await store.put(Buffer.from('fixture-body', 'utf8'));
    const second = await store.put(Buffer.from('fixture-body', 'utf8'));

    expect(second).toEqual(first);
    expect(first.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    await expect(store.read(first.storageKey)).resolves.toEqual(Buffer.from('fixture-body'));
    await expect(store.put(Buffer.alloc(1025))).rejects.toMatchObject({
      code: 'ARTIFACT_TOO_LARGE',
    });
  });
});
