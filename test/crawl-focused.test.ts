import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { SqliteStore } from '../src/storage/sqlite-store.js';
import { FrontierStore } from '../src/frontier/frontier-store.js';
import { expandCandidates } from '../src/crawl-focused.js';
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

const row = (depth = 0): FrontierRow => ({
  url_hash: 'p', url: 'https://hub.example/dir', domain: 'hub.example',
  priority: 1, depth, source: 'seed', parent_hash: null, status: 'fetching', score_json: null,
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

  it('非 keep 页（既非资产也非发现）不展开', async () => {
    const { store, frontier } = setup();
    const cands = await expandCandidates(
      row(),
      label({ is_asset: false, is_discovery: false, role: 'article', discovery_type: null }),
      links,
      frontier,
      store,
      null,
    );
    expect(cands).toHaveLength(0);
  });

  it('资产型但非发现/非枢纽角色（online_instance）不展开', async () => {
    const { store, frontier } = setup();
    const cands = await expandCandidates(
      row(),
      label({ is_asset: true, asset_type: 'instance', is_discovery: false, discovery_type: null, role: 'online_instance' }),
      links,
      frontier,
      store,
      null,
    );
    expect(cands).toHaveLength(0);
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
});
