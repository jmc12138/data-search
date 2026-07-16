import { describe, it, expect } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { buildSnapshot } from '../src/dashboard/data.js';
import { handleRequest } from '../src/server.js';
import { CandidateStore } from '../src/discovery/candidate-store.js';
import { KeywordStore } from '../src/discovery/keyword-store.js';
import { urlHash, normalizeUrl } from '../src/normalize.js';

function freshDb(): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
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
}
function fakeRes(): FakeRes {
  return {
    code: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.code = code; this.headers = headers; },
    end(body = '') { this.body = body; },
  };
}
const req = (method: string, url: string): IncomingMessage => ({ method, url }) as unknown as IncomingMessage;

describe('buildSnapshot', () => {
  it('returns zeroed structure on empty db', () => {
    const db = freshDb();
    const s = buildSnapshot(db);
    expect(s.pages).toMatchObject({ total: 0, ok: 0, keep: 0, extractionBacklog: 0 });
    expect(s.frontier.total).toBe(0);
    expect(s.keywords.total).toBe(0);
    expect(s.candidates.total).toBe(0);
    expect(s.entities.total).toBe(0);
    expect(s.recentPages).toEqual([]);
    expect(typeof s.generatedAt).toBe('string');
    db.close();
  });

  it('reflects populated queues and keep/backlog counts', () => {
    const db = freshDb();
    seedPage(db, 'https://a.com/asset', 1, 0);
    seedPage(db, 'https://a.com/hub', 0, 1);
    seedPage(db, 'https://a.com/plain', 0, 0);
    new KeywordStore(db).add([{ keyword: 'kiwisdr' }]);
    new CandidateStore(db).add([{ url: 'https://x.com/1', kind: 'search' }, { url: 'https://y.com/2', kind: 'related' }]);
    const s = buildSnapshot(db);
    expect(s.pages.total).toBe(3);
    expect(s.pages.keep).toBe(2); // asset + discovery, 不含 plain
    expect(s.pages.extractionBacklog).toBe(2);
    expect(s.keywords.pending).toBe(1);
    expect(s.candidates.pending).toBe(2);
    expect(s.candidatesByKind.map((r) => r.kind).sort()).toEqual(['related', 'search']);
    expect(s.recentPages.length).toBe(3);
    db.close();
  });

  it('aggregates multi-provider labels deterministically (asset if any provider says so)', () => {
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
    expect(s.recentPages.length).toBe(1);
    expect(s.recentPages[0].isAsset).toBe(1);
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
    expect(res.body).toContain('发现引擎看板');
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
