import { describe, it, expect } from 'vitest';
import { SqliteStore } from '../src/storage/sqlite-store.js';
import { normalizeUrl, urlHash } from '../src/normalize.js';
import type { Page } from '../src/models.js';

function freshStore(): SqliteStore {
  const s = new SqliteStore(':memory:');
  s.init();
  return s;
}

function makePage(url: string, status: 'ok' | 'skipped', fetchedAt = new Date().toISOString()): Page {
  return {
    url,
    title: 't',
    text: 'body',
    outboundLinks: [],
    contentHash: 'h',
    fetchedAt,
    status,
  };
}

describe('SqliteStore.statusOf', () => {
  it('未知 hash → undefined', () => {
    const s = freshStore();
    expect(s.statusOf('nope')).toBeUndefined();
    s.close();
  });
  it('upsert 后返回状态', () => {
    const s = freshStore();
    const nu = normalizeUrl('https://e.com/a');
    s.upsertPage(makePage('https://e.com/a', 'ok'), nu, 'e.com');
    expect(s.statusOf(s.hashOf(nu))).toBe('ok');
    s.close();
  });
  it('hashOf 与 urlHash 一致', () => {
    const s = freshStore();
    const nu = normalizeUrl('https://e.com/a');
    expect(s.hashOf(nu)).toBe(urlHash(nu));
    s.close();
  });
});

describe('SqliteStore.hasFreshPage', () => {
  it('ok 且在 ttl 内 → true', () => {
    const s = freshStore();
    const nu = normalizeUrl('https://e.com/a');
    s.upsertPage(makePage('https://e.com/a', 'ok'), nu, 'e.com');
    expect(s.hasFreshPage(s.hashOf(nu), 24)).toBe(true);
    s.close();
  });
  it('ok 但过期 → false', () => {
    const s = freshStore();
    const nu = normalizeUrl('https://e.com/a');
    const old = new Date(Date.now() - 48 * 3600_000).toISOString();
    s.upsertPage(makePage('https://e.com/a', 'ok', old), nu, 'e.com');
    expect(s.hasFreshPage(s.hashOf(nu), 24)).toBe(false);
    s.close();
  });
  it('skipped → false（即便刚抓）', () => {
    const s = freshStore();
    const nu = normalizeUrl('https://e.com/a');
    s.upsertPage(makePage('https://e.com/a', 'skipped'), nu, 'e.com');
    expect(s.hasFreshPage(s.hashOf(nu), 24)).toBe(false);
    s.close();
  });
});

describe('SqliteStore.upsertPage + pageStats', () => {
  it('同 url 二次 upsert 不新增行、bump fetch_count', () => {
    const s = freshStore();
    const nu = normalizeUrl('https://e.com/a');
    s.upsertPage(makePage('https://e.com/a', 'skipped'), nu, 'e.com');
    s.upsertPage(makePage('https://e.com/a', 'ok'), nu, 'e.com');
    const stats = s.pageStats();
    expect(stats.pages).toBe(1);
    expect(stats.ok).toBe(1);
    expect(stats.skipped).toBe(0);
    expect(s.statusOf(s.hashOf(nu))).toBe('ok'); // 状态被覆盖为最新
    s.close();
  });
  it('多域统计 ok/skipped/domains', () => {
    const s = freshStore();
    s.upsertPage(makePage('https://a.com/1', 'ok'), normalizeUrl('https://a.com/1'), 'a.com');
    s.upsertPage(makePage('https://b.com/1', 'ok'), normalizeUrl('https://b.com/1'), 'b.com');
    s.upsertPage(makePage('https://b.com/2', 'skipped'), normalizeUrl('https://b.com/2'), 'b.com');
    const stats = s.pageStats();
    expect(stats.pages).toBe(3);
    expect(stats.ok).toBe(2);
    expect(stats.skipped).toBe(1);
    expect(stats.domains).toBe(2);
    s.close();
  });
});
