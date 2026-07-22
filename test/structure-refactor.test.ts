import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { applySchema, ensureSchema } from '../src/storage/schema.js';
import { rebuildBackfillEdges, recordInstanceEdges } from '../src/storage/edges.js';
import { markSearchDirty, isSearchDirty, clearSearchDirty } from '../src/storage/index-state.js';
import { ensureSpendTable } from '../src/llm/budget.js';
import { buildSnapshot } from '../src/dashboard/data.js';
import { handleRequest } from '../src/server.js';
import { settings } from '../src/config.js';
import { EXTRACTION_SYSTEM_PROMPT } from '../src/extraction/prompt.js';

type DB = InstanceType<typeof Database>;

function freshDb(): DB {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function addInstance(db: DB, id: string, over: Partial<Record<string, unknown>> = {}): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO asset_instances
       (instance_id, entity_id, software, url, host, access, online_status, domain_id, first_seen, updated_at)
     VALUES (@instance_id, @entity_id, @software, @url, @host, @access, @online_status, @domain_id, @now, @now)`,
  ).run({
    instance_id: id,
    entity_id: over.entity_id ?? null,
    software: over.software ?? null,
    url: over.url ?? null,
    host: over.host ?? null,
    access: over.access ?? 'open',
    online_status: over.online_status ?? 'unknown',
    domain_id: over.domain_id ?? null,
    now,
  });
}

function addAggregator(db: DB, urlHash: string, domain: string, over: Partial<Record<string, unknown>> = {}): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO aggregators
       (url_hash, url, domain, agg_type, lists_software, listed_endpoints, listed_count, domain_id, first_seen, updated_at)
     VALUES (@url_hash, @url, @domain, @agg_type, @lists_software, @listed_endpoints, @listed_count, @domain_id, @now, @now)`,
  ).run({
    url_hash: urlHash,
    url: over.url ?? `https://${domain}/p/${urlHash}`,
    domain,
    agg_type: over.agg_type ?? 'receiver_list',
    lists_software: over.lists_software ?? '[]',
    listed_endpoints: over.listed_endpoints ?? '[]',
    listed_count: over.listed_count ?? 0,
    domain_id: over.domain_id ?? null,
    now,
  });
}

describe('applySchema 分阶段 + 迁移', () => {
  it('空库初始化幂等：重复 applySchema 不报错，建出 entities.purpose / sites / index_state', () => {
    const db = freshDb();
    applySchema(db); // 二次调用
    const cols = (db.pragma('table_info(entities)') as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('purpose');
    const objs = db
      .prepare("SELECT name, type FROM sqlite_master WHERE name IN ('sites','index_state')")
      .all() as Array<{ name: string; type: string }>;
    expect(objs.find((o) => o.name === 'sites')?.type).toBe('view');
    expect(objs.find((o) => o.name === 'index_state')?.type).toBe('table');
    db.close();
  });

  it('旧库迁移：无 purpose 列的 entities 被补列，不丢已有数据', () => {
    const db = new Database(':memory:');
    // 模拟旧库：手建一个缺 purpose 的 entities
    db.exec(
      `CREATE TABLE entities (entity_id TEXT PRIMARY KEY, canonical TEXT, kind TEXT, aliases TEXT, description TEXT, updated_at TEXT)`,
    );
    db.prepare("INSERT INTO entities (entity_id, canonical, kind) VALUES ('e1','KiwiSDR','software')").run();
    applySchema(db);
    const cols = (db.pragma('table_info(entities)') as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('purpose');
    const row = db.prepare("SELECT canonical FROM entities WHERE entity_id='e1'").get() as { canonical: string };
    expect(row.canonical).toBe('KiwiSDR'); // 旧数据保留
    db.close();
  });

  it('readOnly 只建表不迁移/不重建图：edges 表存在但为空', () => {
    const db = new Database(':memory:');
    ensureSchema(db);
    // 预置一条 instance_of 数据源，若 readOnly 走了 syncGraph 才会生成边
    addInstance(db, 'i1', { entity_id: 'e1', domain_id: 'sdr' });
    applySchema(db, { readOnly: true });
    const n = (db.prepare('SELECT COUNT(*) c FROM edges').get() as { c: number }).c;
    expect(n).toBe(0); // readOnly 不重建图
    applySchema(db); // 非只读才建图
    expect((db.prepare('SELECT COUNT(*) c FROM edges').get() as { c: number }).c).toBeGreaterThan(0);
    db.close();
  });

  it('purpose 回填：从 protocol_summaries 取，只补空值、缺失不伪造', () => {
    const db = freshDb();
    db.prepare("INSERT INTO entities (entity_id, canonical, kind) VALUES ('p1','JANUS','protocol')").run();
    db.prepare("INSERT INTO entities (entity_id, canonical, kind) VALUES ('p2','NoSummaryProto','protocol')").run();
    db.exec(
      `CREATE TABLE protocol_summaries (entity_id TEXT PRIMARY KEY, canonical TEXT, purpose TEXT, summary_text TEXT)`,
    );
    db.prepare("INSERT INTO protocol_summaries (entity_id, canonical, purpose) VALUES ('p1','JANUS','水声通信标准')").run();
    applySchema(db);
    const p1 = db.prepare("SELECT purpose FROM entities WHERE entity_id='p1'").get() as { purpose: string | null };
    const p2 = db.prepare("SELECT purpose FROM entities WHERE entity_id='p2'").get() as { purpose: string | null };
    expect(p1.purpose).toBe('水声通信标准');
    expect(p2.purpose == null || p2.purpose === '').toBe(true); // 无来源不伪造
    db.close();
  });

  it('purpose 回填不覆盖已有值', () => {
    const db = freshDb();
    db.prepare("INSERT INTO entities (entity_id, canonical, kind, purpose) VALUES ('p1','JANUS','protocol','人工填写')").run();
    db.exec(`CREATE TABLE protocol_summaries (entity_id TEXT PRIMARY KEY, canonical TEXT, purpose TEXT, summary_text TEXT)`);
    db.prepare("INSERT INTO protocol_summaries (entity_id, canonical, purpose) VALUES ('p1','JANUS','机器生成')").run();
    applySchema(db);
    const p1 = db.prepare("SELECT purpose FROM entities WHERE entity_id='p1'").get() as { purpose: string };
    expect(p1.purpose).toBe('人工填写'); // 已有高质量值保留
    db.close();
  });
});

describe('sites 站点级视图', () => {
  it('同域名多页面合并成一条站点，页面数正确聚合', () => {
    const db = freshDb();
    addAggregator(db, 'h1', 'receiverbook.de', { listed_count: 40 });
    addAggregator(db, 'h2', 'receiverbook.de', { listed_count: 72 });
    addAggregator(db, 'h3', 'rx-tx.info', { listed_count: 10 });
    const rows = db.prepare('SELECT domain, page_count, listed_count_max, listed_count_sum FROM sites ORDER BY domain').all() as Array<{
      domain: string;
      page_count: number;
      listed_count_max: number;
      listed_count_sum: number;
    }>;
    const rb = rows.find((r) => r.domain === 'receiverbook.de')!;
    expect(rb.page_count).toBe(2); // 不同 domain 不合并
    expect(rb.listed_count_max).toBe(72); // 单页最大值
    expect(rb.listed_count_sum).toBe(112); // 各页之和（仅参考）
    expect(rows.find((r) => r.domain === 'rx-tx.info')!.page_count).toBe(1);
    db.close();
  });
});

describe('图边：增量写 + first_seen 保留', () => {
  it('recordInstanceEdges 重复写不产生重复边、不重置 first_seen', () => {
    const db = freshDb();
    addInstance(db, 'i1', { entity_id: 'e1', domain_id: 'sdr' });
    recordInstanceEdges(db, 'i1', 'e1', 'sdr');
    const first = db
      .prepare("SELECT first_seen FROM edges WHERE src_id='i1' AND rel='instance_of'")
      .get() as { first_seen: string };
    // 人为回拨 first_seen，再次写入应保留（INSERT OR IGNORE）
    db.prepare("UPDATE edges SET first_seen='2000-01-01T00:00:00.000Z' WHERE src_id='i1'").run();
    recordInstanceEdges(db, 'i1', 'e1', 'sdr');
    const rows = db.prepare("SELECT first_seen FROM edges WHERE src_id='i1' AND rel='instance_of'").all() as Array<{ first_seen: string }>;
    expect(rows).toHaveLength(1); // 无重复
    expect(rows[0].first_seen).toBe('2000-01-01T00:00:00.000Z'); // 未被重置
    expect(first.first_seen).toBeTruthy();
    db.close();
  });

  it('rebuildBackfillEdges 保留已有 backfill 边的 first_seen', () => {
    const db = freshDb();
    addInstance(db, 'i1', { entity_id: 'e1', domain_id: 'sdr' });
    rebuildBackfillEdges(db);
    db.prepare("UPDATE edges SET first_seen='1999-12-31T00:00:00.000Z' WHERE src_id='i1' AND source='backfill'").run();
    rebuildBackfillEdges(db); // 二次全量重建
    const row = db
      .prepare("SELECT first_seen FROM edges WHERE src_id='i1' AND rel='instance_of'")
      .get() as { first_seen: string };
    expect(row.first_seen).toBe('1999-12-31T00:00:00.000Z');
    db.close();
  });

  it('公共后缀域名（ne.jp）不生成 aggregator 边', () => {
    const db = freshDb();
    addInstance(db, 'i1', { entity_id: 'e1', domain_id: 'sdr', url: 'http://x.ne.jp:8073', host: 'x.ne.jp' });
    addAggregator(db, 'h1', 'ne.jp', { lists_software: '["KiwiSDR"]', listed_endpoints: '["http://x.ne.jp:8073"]' });
    rebuildBackfillEdges(db);
    const n = db.prepare("SELECT COUNT(*) c FROM edges WHERE src_kind='aggregator' AND src_id='ne.jp'").get() as { c: number };
    expect(n.c).toBe(0);
    db.close();
  });

  it('listed_endpoints 为空/无效时不生成 aggregates 精确边', () => {
    const db = freshDb();
    addInstance(db, 'i1', { entity_id: 'e1', software: 'KiwiSDR', url: 'http://real:8073', host: 'real' });
    // 端点指向一个库里不存在的实例地址
    addAggregator(db, 'h1', 'good.example', { listed_endpoints: '["http://ghost:9999"]' });
    // 空端点数组
    addAggregator(db, 'h2', 'empty.example', { listed_endpoints: '[]' });
    rebuildBackfillEdges(db);
    const agg = db.prepare("SELECT COUNT(*) c FROM edges WHERE rel='aggregates'").get() as { c: number };
    expect(agg.c).toBe(0); // 无有效端点匹配 → 无精确边
    db.close();
  });

  it('listed_endpoints 命中已知实例 URL → 生成精确 aggregates 边', () => {
    const db = freshDb();
    addInstance(db, 'i1', { entity_id: 'e1', software: 'KiwiSDR', url: 'http://real:8073', host: 'real' });
    addAggregator(db, 'h1', 'good.example', { listed_endpoints: '["http://real:8073"]' });
    rebuildBackfillEdges(db);
    const agg = db
      .prepare("SELECT confidence FROM edges WHERE rel='aggregates' AND src_id='good.example' AND dst_id='i1'")
      .get() as { confidence: number } | undefined;
    expect(agg?.confidence).toBe(1.0); // 完整 URL 精确匹配置信度 1.0
    db.close();
  });
});

describe('index_state 脏标记生命周期', () => {
  it('mark→dirty，clear→not dirty，重复 mark 不产生多行', () => {
    const db = freshDb();
    expect(isSearchDirty(db)).toBe(false);
    markSearchDirty(db);
    markSearchDirty(db);
    expect(isSearchDirty(db)).toBe(true);
    const rows = db.prepare("SELECT COUNT(*) c FROM index_state WHERE k='search_dirty'").get() as { c: number };
    expect(rows.c).toBe(1); // 单行 upsert
    clearSearchDirty(db);
    expect(isSearchDirty(db)).toBe(false);
    db.close();
  });
});

describe('llm_spend kind 分类', () => {
  it('ensureSpendTable 给旧表补 kind 列并按 bucket 回填', () => {
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE llm_spend (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, bucket TEXT NOT NULL, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, cost_usd REAL NOT NULL)`,
    );
    db.prepare("INSERT INTO llm_spend (bucket, tokens_in, tokens_out, cost_usd) VALUES ('flash', 100, 50, 0.001)").run();
    db.prepare("INSERT INTO llm_spend (bucket, tokens_in, tokens_out, cost_usd) VALUES ('serper', 6722, 0, 0)").run();
    db.prepare("INSERT INTO llm_spend (bucket, tokens_in, tokens_out, cost_usd) VALUES ('agent', 0, 0, 0.5)").run();
    ensureSpendTable(db);
    const rows = db.prepare('SELECT bucket, kind FROM llm_spend ORDER BY bucket').all() as Array<{ bucket: string; kind: string }>;
    expect(rows.find((r) => r.bucket === 'flash')!.kind).toBe('llm');
    expect(rows.find((r) => r.bucket === 'serper')!.kind).toBe('serper');
    expect(rows.find((r) => r.bucket === 'agent')!.kind).toBe('agent');
    db.close();
  });

  it('costSummary 用 kind 区分 serper credits 与 LLM 花费，兼容旧 NULL kind', () => {
    const db = freshDb();
    ensureSpendTable(db);
    db.prepare("INSERT INTO llm_spend (bucket, kind, tokens_in, tokens_out, cost_usd) VALUES ('flash','llm',100,50,0.002)").run();
    db.prepare("INSERT INTO llm_spend (bucket, kind, tokens_in, tokens_out, cost_usd) VALUES ('serper','serper',3,0,0)").run();
    // 旧行：kind 为 NULL，靠 bucket 兜底
    db.prepare("INSERT INTO llm_spend (bucket, kind, tokens_in, tokens_out, cost_usd) VALUES ('serper',NULL,5,0,0)").run();
    const snap = buildSnapshot(db);
    expect(snap.costs.serperCalls).toBe(8); // 3 + 5
    expect(snap.costs.llmUsd).toBeCloseTo(0.002, 6);
    expect(snap.costs.tokensIn).toBe(100); // serper 行不计入 LLM token
    db.close();
  });
});

describe('管理端点鉴权', () => {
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
  function req(method: string, url: string, headers: Record<string, string> = {}): IncomingMessage {
    return { method, url, headers } as unknown as IncomingMessage;
  }

  let prevToken: string;
  beforeEach(() => {
    prevToken = settings.ADMIN_TOKEN;
  });
  afterEach(() => {
    (settings as { ADMIN_TOKEN: string }).ADMIN_TOKEN = prevToken;
  });

  it('配置了 token 时，缺 token / 错 token → 401', () => {
    (settings as { ADMIN_TOKEN: string }).ADMIN_TOKEN = 'secret';
    const db = freshDb();
    const r1 = fakeRes();
    handleRequest(db, ':memory:', req('POST', '/api/search/reindex'), r1 as unknown as ServerResponse);
    expect(r1.code).toBe(401);
    const r2 = fakeRes();
    handleRequest(db, ':memory:', req('POST', '/api/search/reindex', { authorization: 'Bearer wrong' }), r2 as unknown as ServerResponse);
    expect(r2.code).toBe(401);
    db.close();
  });

  it('配置了 token 且正确 → 放行（202）', () => {
    (settings as { ADMIN_TOKEN: string }).ADMIN_TOKEN = 'secret';
    const db = freshDb();
    const r = fakeRes();
    handleRequest(db, ':memory:', req('POST', '/api/search/reindex', { authorization: 'Bearer secret' }), r as unknown as ServerResponse);
    expect(r.code).toBe(202);
    db.close();
  });

  it('未配置 token → 公开放行（本地/隧道默认）', () => {
    (settings as { ADMIN_TOKEN: string }).ADMIN_TOKEN = '';
    const db = freshDb();
    const r = fakeRes();
    handleRequest(db, ':memory:', req('POST', '/api/search/reindex'), r as unknown as ServerResponse);
    expect(r.code).toBe(202);
    db.close();
  });
});

describe('抽取 prompt 强化端点', () => {
  it('receiver_list/map 页面要求尽量填全 listed_endpoints', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('listed_endpoints');
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/尽量填全|不要留空/);
  });
});

describe('错误不外露内部细节', () => {
  interface FakeRes {
    code: number;
    headers: Record<string, string>;
    body: string;
    writeHead(code: number, headers: Record<string, string>): void;
    end(body?: string): void;
  }
  function fakeRes(): FakeRes {
    return {
      code: 0, headers: {}, body: '',
      writeHead(code, headers) { this.code = code; this.headers = headers; },
      end(body = '') { this.body = body; },
    };
  }
  it('内部异常（含表名/SQL）不出现在客户端响应，仅返回通用错误', () => {
    const db = freshDb();
    // 删除 snapshot 依赖的表，制造内部异常
    db.exec('DROP TABLE IF EXISTS pages');
    const r = fakeRes();
    handleRequest(db, '/secret/path/budget20.db', { method: 'GET', url: '/api/snapshot', headers: {} } as unknown as IncomingMessage, r as unknown as ServerResponse);
    expect(r.code).toBe(500);
    const j = JSON.parse(r.body);
    expect(j.error).toBe('服务器内部错误');
    expect(r.body).not.toContain('pages'); // 不泄露表名
    expect(r.body).not.toContain('/secret/path'); // 不泄露路径
    expect(r.body.toLowerCase()).not.toContain('sqlite');
    db.close();
  });
});
