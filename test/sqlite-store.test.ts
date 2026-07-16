import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite-store.js';
import type { Store } from '../src/storage/store.js';
import { normalizeUrl, urlHash } from '../src/normalize.js';
import { applySchema } from '../src/storage/schema.js';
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

describe('Store contract', () => {
  it('exposes every operation used by the crawler, including lifecycle', () => {
    const store: Store = freshStore();
    expect(store.hashOf('https://example.com/')).toHaveLength(40);
    expect(store.statusOf(store.hashOf('https://example.com/'))).toBeUndefined();
    store.close();
  });
});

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

describe('SqliteStore.updateRenderedPage', () => {
  // 用临时文件库（非 :memory:），以便另开连接断言 text 真被回写
  function tmpStore(): { s: SqliteStore; path: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'dsstore-'));
    const path = join(dir, 'test.db');
    const s = new SqliteStore(path);
    s.init();
    return { s, path, dir };
  }

  it('回写渲染正文/标题/状态，且不新增行、不动 raw_html_path/domain', () => {
    const { s, path, dir } = tmpStore();
    const url = 'https://e.com/list';
    const nu = normalizeUrl(url);
    // 静态抓：skipped + 有 raw_html_path
    s.upsertPage(
      { ...makePage(url, 'skipped'), title: '静态标题', text: '静态短正文' },
      nu, 'e.com', 'data/raw/abc.html',
    );
    // 渲染回写：ok + JS 渲染出的长正文
    s.updateRenderedPage(nu, {
      url, title: '渲染后标题', text: 'JS 渲染出的实例列表 kiwisdr openwebrx',
      outboundLinks: [], contentHash: 'newhash', fetchedAt: new Date().toISOString(), status: 'ok',
    });

    expect(s.statusOf(s.hashOf(nu))).toBe('ok');
    expect(s.pageStats().pages).toBe(1); // 没新增行
    s.close();

    // 另开连接核对字段
    const raw = new Database(path);
    const row = raw.prepare('SELECT title, text, content_hash, raw_html_path, domain, status FROM pages WHERE url_hash = ?')
      .get(urlHash(nu)) as { title: string; text: string; content_hash: string; raw_html_path: string; domain: string; status: string };
    raw.close();
    rmSync(dir, { recursive: true, force: true });

    expect(row.title).toBe('渲染后标题');
    expect(row.text).toContain('实例列表');
    expect(row.content_hash).toBe('newhash');
    expect(row.status).toBe('ok');
    expect(row.raw_html_path).toBe('data/raw/abc.html'); // 未被清空
    expect(row.domain).toBe('e.com'); // 未被改动
  });

  it('对不存在的页面回写是 no-op（不报错、不插入）', () => {
    const { s, dir } = tmpStore();
    const nu = normalizeUrl('https://nope.com/x');
    s.updateRenderedPage(nu, {
      url: 'https://nope.com/x', title: 't', text: 'x',
      outboundLinks: [], contentHash: 'h', fetchedAt: new Date().toISOString(), status: 'ok',
    });
    expect(s.pageStats().pages).toBe(0);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('schema 单一来源 (B1/B2/B3)', () => {
  function tableNames(dbPath: string): string[] {
    const raw = new Database(dbPath);
    const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    raw.close();
    return rows.map((r) => r.name);
  }

  it('applySchema 建出全部活表：pages/links/page_labels/domain_labels/crawl_frontier', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsschema-'));
    const path = join(dir, 't.db');
    const db = new Database(path);
    applySchema(db);
    db.close();
    const names = tableNames(path);
    for (const t of ['pages', 'links', 'page_labels', 'domain_labels', 'crawl_frontier', 'page_extractions', 'entities', 'entity_aliases', 'page_entities', 'asset_instances', 'crawl_runs', 'search_keywords', 'url_candidates']) {
      expect(names, `缺少活表 ${t}`).toContain(t);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('已删除的死表不再被建出（key_targets/domain_stats/审计四表）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsschema2-'));
    const path = join(dir, 't.db');
    const db = new Database(path);
    applySchema(db);
    db.close();
    const names = tableNames(path);
    for (const t of ['key_targets', 'domain_stats', 'runs', 'search_log', 'llm_calls', 'fetch_log']) {
      expect(names, `死表 ${t} 不应存在`).not.toContain(t);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('SqliteStore.init 与 applySchema 等价（同一份 schema.sql）', () => {
    const dirA = mkdtempSync(join(tmpdir(), 'dsschemaA-'));
    const dirB = mkdtempSync(join(tmpdir(), 'dsschemaB-'));
    const sa = new SqliteStore(join(dirA, 'a.db')); sa.init(); sa.close();
    const dbB = new Database(join(dirB, 'b.db')); applySchema(dbB); dbB.close();
    expect(tableNames(join(dirA, 'a.db')).sort()).toEqual(tableNames(join(dirB, 'b.db')).sort());
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });
});
