import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { SqliteStore } from '../src/storage/sqlite-store.js';
import { FrontierStore } from '../src/frontier/frontier-store.js';
import { expandCandidates, makeDomainGate, withTimeout } from '../src/crawl-focused.js';
import { normalizeUrl } from '../src/normalize.js';
import type { FrontierRow } from '../src/frontier/frontier-store.js';
import type { PageLabel } from '../src/taxonomy.js';

type DB = InstanceType<typeof Database>;

function setup(): { db: DB; store: SqliteStore; frontier: FrontierStore } {
  const db = new Database(':memory:') as DB;
  const store = new SqliteStore(db);
  store.init();
  return { db, store, frontier: new FrontierStore(db) };
}

const row = (depth = 0, tunnel_hops = 0): FrontierRow => ({
  url_hash: 'p', url: 'https://hub.example/dir', domain: 'hub.example',
  priority: 1, depth, tunnel_hops, source: 'seed', parent_hash: null, status: 'fetching', score_json: null,
});

const label = (over: Partial<PageLabel> = {}): PageLabel => ({
  is_asset: false, asset_type: null, is_discovery: true, discovery_type: 'directory',
  role: 'directory', entity_name: null, confidence: 0.9, evidence: '', ...over,
});

const links = [
  { url: 'https://a.com/sdr/receivers', anchor: 'WebSDR receivers list' },
  { url: 'https://youtube.com/watch?v=1', anchor: 'video' },
  { url: 'https://b.com/login', anchor: 'login' },
];

describe('expandCandidates', () => {
  it('发现型目录页展开外链：黑名单硬过滤，相关目录链接优先级高于登录噪声', async () => {
    const { store, frontier } = setup();
    const cands = await expandCandidates(row(), label(), links, frontier, store, null);
    const urls = cands.map((c) => c.url);
    expect(urls).toContain('https://a.com/sdr/receivers');
    // 黑名单域（youtube）被硬过滤
    expect(urls).not.toContain('https://youtube.com/watch?v=1');
    // 登录页负向关键词被降权：相关目录链接排在它前面
    const sdr = cands.find((c) => c.url.includes('/sdr/'));
    const login = cands.find((c) => c.url.includes('/login'));
    expect(sdr).toBeDefined();
    if (login) expect(sdr!.priority).toBeGreaterThan(login.priority);
  });

  it('非 keep 页 tunneling：未超跳数则穿隧展开，子链 tunnelHops+1；超跳数则停', async () => {
    const { store, frontier } = setup();
    const nonKeep = label({ is_asset: false, is_discovery: false, role: 'article', discovery_type: null });
    // tunnel_hops=0 < MAX_TUNNEL_HOPS → 穿隧展开高相关链接，子链 hops=1
    const tunneled = await expandCandidates(row(0, 0), nonKeep, links, frontier, store, null);
    const sdr = tunneled.find((c) => c.url.includes('/sdr/'));
    expect(sdr?.tunnelHops).toBe(1);
    // 达到上限 → 不再穿隧
    const { store: s2, frontier: f2 } = setup();
    const capped = await expandCandidates(row(0, 2), nonKeep, links, f2, s2, null);
    expect(capped).toHaveLength(0);
  });

  it('穿隧展开的优先级被额外衰减（低于同链接正常展开）', async () => {
    const { store, frontier } = setup();
    const normal = await expandCandidates(row(0, 0), label(), links, frontier, store, null);
    const { store: s2, frontier: f2 } = setup();
    const tunneled = await expandCandidates(
      row(0, 0),
      label({ is_asset: true, asset_type: 'instance', is_discovery: false, discovery_type: null, role: 'online_instance' }),
      links,
      f2,
      s2,
      null,
    );
    const nSdr = normal.find((c) => c.url.includes('/sdr/'))!;
    const tSdr = tunneled.find((c) => c.url.includes('/sdr/'));
    if (tSdr) expect(tSdr.priority).toBeLessThan(nSdr.priority);
  });

  it('超过最大深度不展开', async () => {
    const { store, frontier } = setup();
    const cands = await expandCandidates(row(99), label(), links, frontier, store, null);
    expect(cands).toHaveLength(0);
  });

  it('已抓过(ok)或已在 frontier 的链接不再入队', async () => {
    const { store, frontier } = setup();
    const nu = normalizeUrl('https://a.com/sdr/receivers');
    // 预置为已在 frontier
    frontier.enqueue([{ url: 'https://a.com/sdr/receivers', normalizedUrl: nu, domain: 'a.com', priority: 0.5, depth: 1, source: 'outlink' }]);
    const cands = await expandCandidates(row(), label(), links, frontier, store, null);
    expect(cands.map((c) => c.url)).not.toContain('https://a.com/sdr/receivers');
  });

  it('bfs 模式：无标签也无差别展开全部非黑名单链接，均匀优先级', async () => {
    const { store, frontier } = setup();
    const cands = await expandCandidates(row(), null, links, frontier, store, null, 'bfs');
    const focusedCount = (await expandCandidates(row(), label(), links, frontier, store, null)).length;
    expect(cands.length).toBeGreaterThanOrEqual(focusedCount);
    expect(new Set(cands.map((c) => c.priority)).size).toBe(1);
    expect(cands.every((c) => c.tunnelHops === 0)).toBe(true);
  });
});

describe('expandCandidates 相关度门槛与同域上限', () => {
  it('不相关的非枢纽域外链（google 等噪声）不入队，即便父页是目录', async () => {
    const { store, frontier } = setup();
    const noisy = [
      { url: 'https://google.com/', anchor: 'search' },
      { url: 'https://news.ycombinator.com/item?id=1', anchor: 'comments' },
      { url: 'https://a.com/sdr/receivers', anchor: 'WebSDR receivers list' },
    ];
    const cands = await expandCandidates(row(), label(), noisy, frontier, store, null);
    const urls = cands.map((c) => c.url);
    expect(urls).toContain('https://a.com/sdr/receivers');
    expect(urls).not.toContain('https://google.com/');
    expect(urls).not.toContain('https://news.ycombinator.com/item?id=1');
  });

  it('同域 frontier 总量达到硬上限后，该域不再入队', async () => {
    const { store, frontier } = setup();
    // 预填满 a.com 的配额（PER_DOMAIN_QUEUE_CAP=300）
    frontier.enqueue(
      Array.from({ length: 300 }, (_, i) => ({
        url: `https://a.com/p${i}`, normalizedUrl: normalizeUrl(`https://a.com/p${i}`),
        domain: 'a.com', priority: 0.5, depth: 1, source: 'outlink' as const,
      })),
    );
    const cands = await expandCandidates(
      row(), label(),
      [{ url: 'https://a.com/sdr/receivers-new', anchor: 'WebSDR receivers list' }],
      frontier, store, null,
    );
    expect(cands).toHaveLength(0);
  });
});

describe('withTimeout', () => {
  it('按时完成原样返回；超时抛错', async () => {
    await expect(withTimeout(Promise.resolve(42), 100, 'x')).resolves.toBe(42);
    const hang = new Promise(() => {});
    await expect(withTimeout(hang, 20, 'https://slow.example')).rejects.toThrow(/超时/);
  });
});

describe('makeDomainGate', () => {
  it('同域串行受限、异域并行不受影响', async () => {
    const gate = makeDomainGate(1);
    let aActive = 0;
    let aMaxActive = 0;
    const task = (): Promise<void> =>
      new Promise((resolve) => {
        aActive++;
        aMaxActive = Math.max(aMaxActive, aActive);
        setTimeout(() => {
          aActive--;
          resolve();
        }, 5);
      });
    await Promise.all([
      gate('a.com', task),
      gate('a.com', task),
      gate('b.com', task),
    ]);
    expect(aMaxActive).toBeLessThanOrEqual(2); // a.com 串行 + b.com 一个并行
  });

  it('domain 为空或不限并发时直接执行', async () => {
    const unlimited = makeDomainGate(0);
    let ran = 0;
    await unlimited('a.com', async () => {
      ran++;
    });
    await makeDomainGate(1)(null, async () => {
      ran++;
    });
    expect(ran).toBe(2);
  });
});
