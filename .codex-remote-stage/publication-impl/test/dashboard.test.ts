import { describe, it, expect } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import { openWritableDatabase } from '../src/storage/database.js';
import { buildSnapshot } from '../src/dashboard/data.js';
import { handleRequest } from '../src/server.js';
import { safeRequestPath } from '../src/interfaces/http/server.js';
import { urlHash, normalizeUrl } from '../src/core/normalize.js';

function freshDb(): InstanceType<typeof Database> {
  return openWritableDatabase(':memory:');
}

function seedPage(db: InstanceType<typeof Database>, url: string, asset: number, disc: number): void {
  const norm = normalizeUrl(url);
  const h = urlHash(norm);
  db.prepare(
    `INSERT INTO pages (url_hash, url, normalized_url, domain, status, title, text, fetched_at)
     VALUES (?, ?, ?, ?, 'ok', 't', 'body', ?)`,
  ).run(h, url, norm, new URL(url).hostname, new Date().toISOString());
  db.prepare(
    `INSERT INTO page_labels (url_hash, provider, is_asset, is_discovery, role, model)
     VALUES (?, 'test', ?, ?, 'hub', 'test')`,
  ).run(h, asset, disc);
}

interface FakeRes {
  code: number;
  headers: Record<string, string>;
  body: string;
  writeHead(code: number, headers: Record<string, string>): void;
  end(body?: string): void;
  on(event: string, cb: () => void): void;
}
function fakeRes(): FakeRes {
  return {
    code: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.code = code; this.headers = headers; },
    end(body = '') { this.body = body; },
    on(_event: string, _cb: () => void) { /* no-op for tests */ },
  };
}
const req = (method: string, url: string): IncomingMessage => ({ method, url }) as unknown as IncomingMessage;

describe('buildSnapshot', () => {
  it('returns zeroed structure on empty db', () => {
    const db = freshDb();
    const s = buildSnapshot(db);
    expect(s.pages).toMatchObject({ total: 0, ok: 0, keep: 0, extractionBacklog: 0 });
    expect(s.frontier.total).toBe(0);
    expect(s.extraction.total).toBe(0);
    expect(s.software.total).toBe(0);
    expect(s.protocols.total).toBe(0);
    expect(s.assets.total).toBe(0);
    expect(s.aggregators.total).toBe(0);
    expect(s.softwareList).toEqual([]);
    expect(s.protocolList).toEqual([]);
    expect(s.assetList).toEqual([]);
    expect(s.aggregatorList).toEqual([]);
    expect(typeof s.generatedAt).toBe('string');
    db.close();
  });

  it('reflects keep / extraction backlog counts', () => {
    const db = freshDb();
    seedPage(db, 'https://a.com/asset', 1, 0);
    seedPage(db, 'https://a.com/hub', 0, 1);
    seedPage(db, 'https://a.com/plain', 0, 0);
    const s = buildSnapshot(db);
    expect(s.pages.total).toBe(3);
    expect(s.pages.ok).toBe(3);
    expect(s.pages.keep).toBe(2); // asset + discovery, 不含 plain
    expect(s.pages.extractionBacklog).toBe(2); // keep 页尚未抽取
    db.close();
  });

  it('multi-provider labels: keep 页取 MAX 聚合（任一 provider 判资产即保留）', () => {
    const db = freshDb();
    const url = 'https://m.com/p';
    const norm = normalizeUrl(url);
    const h = urlHash(norm);
    db.prepare(
      `INSERT INTO pages (url_hash, url, normalized_url, domain, status, title, text, fetched_at)
       VALUES (?, ?, ?, ?, 'ok', 't', 'body', ?)`,
    ).run(h, url, norm, 'm.com', new Date().toISOString());
    // 两个 provider 判定分歧：一个说非资产、一个说资产 → MAX 聚合应记为资产。
    db.prepare(`INSERT INTO page_labels (url_hash, provider, is_asset, is_discovery, role, model) VALUES (?, 'glm-5.2', 0, 0, 'other', 'glm-5.2')`).run(h);
    db.prepare(`INSERT INTO page_labels (url_hash, provider, is_asset, is_discovery, role, model) VALUES (?, 'deepseek-pro', 1, 0, 'asset', 'deepseek-pro')`).run(h);
    const s = buildSnapshot(db);
    expect(s.pages.total).toBe(1);
    expect(s.pages.keep).toBe(1); // MAX(is_asset)=1 → 保留
    db.close();
  });
});

describe('handleRequest', () => {
  it('serves dashboard HTML at /', () => {
    const db = freshDb();
    const res = fakeRes();
    handleRequest(db, ':memory:', req('GET', '/'), res as unknown as ServerResponse);
    expect(res.code).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('资产发现看板');
    db.close();
  });

  it('serves JSON snapshot at /api/snapshot', () => {
    const db = freshDb();
    seedPage(db, 'https://a.com/asset', 1, 0);
    const res = fakeRes();
    handleRequest(db, 'data/crawl.db', req('GET', '/api/snapshot'), res as unknown as ServerResponse);
    expect(res.code).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    const j = JSON.parse(res.body);
    expect(j.db).toBe('data/crawl.db');
    expect(j.pages.total).toBe(1);
    db.close();
  });

  it('404 on unknown path', () => {
    const db = freshDb();
    const res = fakeRes();
    handleRequest(db, ':memory:', req('GET', '/nope'), res as unknown as ServerResponse);
    expect(res.code).toBe(404);
    db.close();
  });
});

describe('safeRequestPath', () => {
  it('只保留 pathname，不回显 query、fragment 或非法 URL', () => {
    expect(safeRequestPath('/api/run-report?token=secret#section')).toBe('/api/run-report');
    expect(safeRequestPath('https://user:pass@example.com/path?q=secret')).toBe('/path');
    expect(safeRequestPath('http://[')).toBe('[invalid-url]');
  });
});
