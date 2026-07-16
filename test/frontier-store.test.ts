import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { normalizeUrl } from '../src/normalize.js';
import { FrontierStore, type FrontierEntry } from '../src/frontier/frontier-store.js';

type DB = InstanceType<typeof Database>;

function freshDb(): DB {
  const db = new Database(':memory:') as DB;
  applySchema(db);
  return db;
}

function entry(url: string, priority: number, extra: Partial<FrontierEntry> = {}): FrontierEntry {
  const nu = normalizeUrl(url);
  return {
    url,
    normalizedUrl: nu,
    domain: new URL(url).hostname,
    priority,
    depth: 0,
    source: 'outlink',
    ...extra,
  };
}

describe('FrontierStore.enqueue', () => {
  it('新 URL 入队并计数，重复 URL 不重复计数', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    expect(f.enqueue([entry('https://a.com/x', 0.5)])).toBe(1);
    expect(f.enqueue([entry('https://a.com/x', 0.5)])).toBe(0);
    expect(f.stats().queued).toBe(1);
    db.close();
  });

  it('规范化去重：带跟踪参数/尾斜杠的同页只入一次', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/x/', 0.5)]);
    expect(f.has(normalizeUrl('https://a.com/x?utm_source=z'))).toBe(true);
    expect(f.enqueue([entry('https://a.com/x?utm_source=z', 0.5)])).toBe(0);
    db.close();
  });

  it('重复入队只抬升优先级，不降低', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/x', 0.3)]);
    f.enqueue([entry('https://a.com/x', 0.9)]);
    f.enqueue([entry('https://a.com/x', 0.1)]);
    const [row] = f.dequeue(1);
    expect(row.priority).toBeCloseTo(0.9);
    db.close();
  });
});

describe('FrontierStore.dequeue', () => {
  it('按 priority 降序出队并置 fetching', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/lo', 0.2), entry('https://a.com/hi', 0.8), entry('https://a.com/mid', 0.5)]);
    const rows = f.dequeue(2);
    expect(rows.map((r) => r.url)).toEqual(['https://a.com/hi', 'https://a.com/mid']);
    expect(f.stats()).toMatchObject({ fetching: 2, queued: 1 });
  });

  it('已出队的不会被再次 dequeue（断点续跑安全）', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/x', 0.5)]);
    expect(f.dequeue(5)).toHaveLength(1);
    expect(f.dequeue(5)).toHaveLength(0);
    db.close();
  });
});

describe('FrontierStore.mark / stats / domain', () => {
  it('mark done 计入该域完成数', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/1', 0.5), entry('https://a.com/2', 0.4)]);
    const rows = f.dequeue(2);
    f.mark(rows[0].url_hash, 'done');
    f.mark(rows[1].url_hash, 'blocked');
    expect(f.doneCountForDomain('a.com')).toBe(1);
    expect(f.stats()).toMatchObject({ done: 1, blocked: 1, fetching: 0 });
    db.close();
  });

  it('countForDomain 统计该域全部状态的行数', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/1', 0.5), entry('https://a.com/2', 0.4), entry('https://b.com/1', 0.3)]);
    const rows = f.dequeue(1);
    f.mark(rows[0].url_hash, 'done');
    expect(f.countForDomain('a.com')).toBe(2);
    expect(f.countForDomain('b.com')).toBe(1);
    expect(f.countForDomain('c.com')).toBe(0);
    db.close();
  });

  it('resetStaleFetching 把遗留 fetching 行重置回 queued，不碰其他状态', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/1', 0.5), entry('https://a.com/2', 0.4)]);
    const rows = f.dequeue(2);
    f.mark(rows[0].url_hash, 'done');
    expect(f.stats()).toMatchObject({ fetching: 1, done: 1, queued: 0 });
    expect(f.resetStaleFetching()).toBe(1);
    expect(f.stats()).toMatchObject({ fetching: 0, done: 1, queued: 1 });
    expect(f.dequeue(5)).toHaveLength(1); // 重置后可续跑
    db.close();
  });

  it('knownHashes 批量返回已在队的 hash', () => {
    const db = freshDb();
    const f = new FrontierStore(db);
    f.enqueue([entry('https://a.com/1', 0.5)]);
    const known = f.dequeue(1)[0].url_hash;
    const result = f.knownHashes([known, 'not-in-frontier']);
    expect(result.has(known)).toBe(true);
    expect(result.has('not-in-frontier')).toBe(false);
    db.close();
  });
});
