import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { applySchema } from './storage/schema.js';
import { isSearchDirty, clearSearchDirty } from './storage/index-state.js';
import { BudgetLedger } from './llm/budget.js';
import { isMainModule } from './main-module.js';
import { buildSnapshot, buildTimeseries, buildRunTimeseries, exportCsv, softwarePage, protocolPage, hardwarePage, domainOptions, type ExportType } from './dashboard/data.js';
import { DASHBOARD_HTML } from './dashboard/page.js';
import {
  keywordSearch,
  vectorSearch,
  rebuildFts,
  collectDocs,
  rebuildVec,
  indexStats,
  type SearchHit,
} from './search/store.js';
import { hybridSearch, agenticSearch, retrieveForSearch, answerStream, buildSearchExport } from './search/agent.js';
import { handleChatCompletions, handleModels } from './search/chat.js';
import { runGithubEnrich, githubStats, githubList, githubGet, ensureGithubTable, type EnrichStats } from './github/enrich.js';
import { runProtocolSummarize, protocolStats, protocolList, protocolGet, ensureProtocolTable, type ProtoStats } from './protocol/summary.js';
import { runAggregatorSummarize, aggregatorSummaryStats, aggregatorGet, ensureAggregatorSummaryTable, type AggStats } from './aggregator/summary.js';
import { domainSummaryGet, domainSummaryStats } from './domain-summaries.js';

const EXPORT_TYPES: ExportType[] = ['software', 'protocol', 'hardware', 'asset', 'aggregator'];
const SEARCH_KINDS = new Set(['all', 'software', 'protocol', 'hardware', 'asset', 'aggregator']);

type DB = InstanceType<typeof Database>;

/** snapshot 短 TTL 缓存：轮询间隔内复用，避免每次请求都跑十几条全表统计。 */
const SNAPSHOT_TTL_MS = 5000;
const snapshotCache = new Map<string, { at: number; body: string }>();

/** 后台任务状态（向量重建 / GitHub 富集）——单进程内存态，供前端轮询。 */
const reindexState = { running: false, startedAt: '' as string, fts: 0, vec: 0, error: '' as string, at: '' as string };
const githubState = {
  running: false,
  startedAt: '' as string,
  stats: null as EnrichStats | null,
  error: '' as string,
  at: '' as string,
};
const protocolState = {
  running: false,
  startedAt: '' as string,
  stats: null as ProtoStats | null,
  error: '' as string,
  at: '' as string,
};
const aggregatorState = {
  running: false,
  startedAt: '' as string,
  stats: null as AggStats | null,
  error: '' as string,
  at: '' as string,
};

export interface ServerArgs {
  db: string;
  port: number;
  host: string;
}

/** 发送响应体：客户端支持且体积超过 1KB 时 gzip 压缩（看板全量列表约 2MB，压缩后显著加快慢链路加载）。 */
function sendBody(res: ServerResponse, code: number, headers: Record<string, string>, body: string): void {
  const accept = String(res.req?.headers['accept-encoding'] ?? '');
  if (body.length > 1024 && /\bgzip\b/.test(accept)) {
    const buf = gzipSync(Buffer.from(body, 'utf8'));
    res.writeHead(code, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
    res.end(buf);
    return;
  }
  res.writeHead(code, headers);
  res.end(body);
}

function sendJson(res: ServerResponse, code: number, obj: unknown): void {
  sendBody(res, code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(obj));
}

/** 500 统一处理：完整异常写服务端日志，只回客户端一句通用错误，不外露内部堆栈/SQL/路径。 */
function sendServerError(res: ServerResponse, where: string, e: unknown): void {
  console.error(pc.red(`[server] ${where} 处理失败: ${(e as Error).stack ?? String(e)}`));
  sendJson(res, 500, { error: '服务器内部错误' });
}

/**
 * 管理/昂贵端点鉴权：settings.ADMIN_TOKEN 为空时放行（localhost/隧道内网默认）；
 * 设了值则要求 Authorization: Bearer <token>。未通过返回 401 并已结束响应，返回 false。
 */
function requireAdmin(req: IncomingMessage, res: ServerResponse): boolean {
  const token = settings.ADMIN_TOKEN;
  if (!token) return true;
  const auth = String(req.headers['authorization'] ?? '');
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (m && m[1] === token) return true;
  sendJson(res, 401, { error: '未授权：需要有效的管理令牌' });
  return false;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      data += c;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** 后台重建向量索引（FTS 已同步建好）；BGE 不可用则记录错误。 */
function startReindex(db: DB): void {
  if (reindexState.running) return;
  reindexState.running = true;
  reindexState.startedAt = new Date().toISOString();
  reindexState.error = '';
  void (async () => {
    try {
      const docs = collectDocs(db);
      reindexState.fts = rebuildFts(db, docs);
      reindexState.vec = await rebuildVec(db, docs);
      clearSearchDirty(db); // 索引已跟上最新数据
    } catch (e) {
      reindexState.error = (e as Error).message;
    } finally {
      reindexState.running = false;
      reindexState.at = new Date().toISOString();
    }
  })();
}

function startGithubEnrich(db: DB, limit: number, onlyMissing: boolean): void {
  if (githubState.running) return;
  githubState.running = true;
  githubState.startedAt = new Date().toISOString();
  githubState.error = '';
  void (async () => {
    try {
      githubState.stats = await runGithubEnrich(db, {
        limit,
        onlyMissing,
        allowSearch: true,
        concurrency: Number(process.env.GH_CONC) || 40,
        onProgress: (s) => {
          githubState.stats = s;
        },
      });
    } catch (e) {
      githubState.error = (e as Error).message;
    } finally {
      githubState.running = false;
      githubState.at = new Date().toISOString();
    }
  })();
}

function startProtocolSummarize(db: DB, limit: number, onlyMissing: boolean): void {
  if (protocolState.running) return;
  protocolState.running = true;
  protocolState.startedAt = new Date().toISOString();
  protocolState.error = '';
  void (async () => {
    try {
      protocolState.stats = await runProtocolSummarize(db, {
        limit,
        onlyMissing,
        concurrency: Number(process.env.PR_CONC) || 60,
        onProgress: (s) => {
          protocolState.stats = s;
        },
      });
    } catch (e) {
      protocolState.error = (e as Error).message;
    } finally {
      protocolState.running = false;
      protocolState.at = new Date().toISOString();
    }
  })();
}

function startAggregatorSummarize(db: DB, limit: number, onlyMissing: boolean): void {
  if (aggregatorState.running) return;
  aggregatorState.running = true;
  aggregatorState.startedAt = new Date().toISOString();
  aggregatorState.error = '';
  void (async () => {
    try {
      aggregatorState.stats = await runAggregatorSummarize(db, {
        limit,
        onlyMissing,
        concurrency: Number(process.env.AGG_CONC) || 60,
        onProgress: (s) => {
          aggregatorState.stats = s;
        },
      });
    } catch (e) {
      aggregatorState.error = (e as Error).message;
    } finally {
      aggregatorState.running = false;
      aggregatorState.at = new Date().toISOString();
    }
  })();
}

async function handleSearch(db: DB, url: URL, res: ServerResponse): Promise<void> {
  const q = (url.searchParams.get('q') ?? '').trim();
  const mode = url.searchParams.get('mode') ?? 'keyword';
  const kind = url.searchParams.get('kind') ?? 'all';
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  if (!q) return sendJson(res, 400, { error: 'q 不能为空' });
  if (!SEARCH_KINDS.has(kind)) return sendJson(res, 400, { error: `kind 非法：${kind}` });
  try {
    if (mode === 'all') {
      // 一次调用并行跑三种检索，三组结果一起返回。
      const [keyword, ragRes, agentic] = await Promise.all([
        Promise.resolve().then(() => keywordSearch(db, q, kind, limit)),
        (async () => {
          const vec: SearchHit[] = await vectorSearch(db, q, kind, limit);
          const hits = vec.length ? vec : keywordSearch(db, q, kind, limit);
          const note = vec.length ? '' : 'BGE 向量索引不可用或为空，已回退关键词检索。请先「重建索引」。';
          return { hits, note };
        })(),
        agenticSearch(db, q, kind, limit),
      ]);
      return sendJson(res, 200, {
        mode,
        q,
        kind,
        keyword: { hits: keyword },
        rag: ragRes,
        agentic,
      });
    }
    if (mode === 'quick') {
      // 只跑关键词 + 向量（秒回）；agentic 由前端单独异步请求。
      const [keyword, ragRes] = await Promise.all([
        Promise.resolve().then(() => keywordSearch(db, q, kind, limit)),
        (async () => {
          const vec: SearchHit[] = await vectorSearch(db, q, kind, limit);
          const hits = vec.length ? vec : keywordSearch(db, q, kind, limit);
          const note = vec.length ? '' : 'BGE 向量索引不可用或为空，已回退关键词检索。请先「重建索引」。';
          return { hits, note };
        })(),
      ]);
      return sendJson(res, 200, { mode, q, kind, keyword: { hits: keyword }, rag: ragRes });
    }
    if (mode === 'keyword') {
      const hits = keywordSearch(db, q, kind, limit);
      return sendJson(res, 200, { mode, q, kind, hits });
    }
    if (mode === 'rag') {
      const vec: SearchHit[] = await vectorSearch(db, q, kind, limit);
      const hits = vec.length ? vec : keywordSearch(db, q, kind, limit);
      const note = vec.length ? '' : 'BGE 向量索引不可用或为空，已回退关键词检索。请先「重建索引」。';
      return sendJson(res, 200, { mode, q, kind, hits, note });
    }
    if (mode === 'hybrid') {
      const hits = await hybridSearch(db, q, kind, limit);
      return sendJson(res, 200, { mode, q, kind, hits });
    }
    if (mode === 'agentic') {
      const r = await agenticSearch(db, q, kind, limit);
      return sendJson(res, 200, { mode, q, kind, ...r });
    }
    return sendJson(res, 400, { error: `mode 必须是 keyword|rag|hybrid|agentic` });
  } catch (e) {
    return sendServerError(res, url.pathname, e);
  }
}

/** 搜索页流式端点：先推 results（结果表 + 分组），再逐块推 delta（AI 作答），最后 done。SSE，不走 gzip。 */
async function handleSearchStream(db: DB, url: URL, res: ServerResponse): Promise<void> {
  const q = (url.searchParams.get('q') ?? '').trim();
  const kind = url.searchParams.get('kind') ?? 'all';
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 30));
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  try {
    if (!q) {
      send('error', { message: 'q 不能为空' });
      res.end();
      return;
    }
    if (!SEARCH_KINDS.has(kind)) {
      send('error', { message: `kind 非法：${kind}` });
      res.end();
      return;
    }
    const { subQueries, hits, groups } = await retrieveForSearch(db, q, kind, limit);
    send('results', { q, kind, subQueries, hits, groups });
    // AI 依据同一批命中作答，逐块流式推送。
    const ctx = hits.slice(0, 24);
    await answerStream(q, ctx, (t) => send('delta', { t }));
    send('done', { costNote: `${subQueries.length} 个子查询 · ${hits.length} 条命中` });
  } catch (e) {
    send('error', { message: (e as Error).message });
  } finally {
    res.end();
  }
}

/** 处理单个请求。 */
export function handleRequest(db: DB, dbPath: string, req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';

  if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    sendBody(res, 200, { 'content-type': 'text/html; charset=utf-8' }, DASHBOARD_HTML);
    return;
  }

  // ---------- OpenAI 兼容问答端点（供 Open WebUI 等聊天前端接入） ----------
  if (method === 'GET' && url.pathname === '/v1/models') {
    handleModels(res);
    return;
  }
  if (method === 'POST' && url.pathname === '/v1/chat/completions') {
    void readBody(req)
      .then((body) => handleChatCompletions(db, res, body))
      .catch((e) => sendJson(res, 400, { error: { message: (e as Error).message } }));
    return;
  }

  if (method === 'GET' && url.pathname === '/api/snapshot') {
    try {
      const recent = Number(url.searchParams.get('recent')) || 50;
      const cacheKey = `${dbPath}\u0000${recent}`;
      const cached = snapshotCache.get(cacheKey);
      let body: string;
      if (cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) {
        body = cached.body;
      } else {
        const minRelevance = settings.EXTRACT?.MIN_RELEVANCE ?? 0.5;
        body = JSON.stringify({ ...buildSnapshot(db, { recent, minRelevance }), db: dbPath });
        snapshotCache.set(cacheKey, { at: Date.now(), body });
      }
      sendBody(res, 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body);
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }

  if (method === 'GET' && url.pathname === '/api/export') {
    const type = (url.searchParams.get('type') ?? '') as ExportType;
    if (!EXPORT_TYPES.includes(type)) {
      sendJson(res, 400, { error: `type 必须是 ${EXPORT_TYPES.join('|')}` });
      return;
    }
    try {
      const csv = exportCsv(db, type);
      const stamp = new Date().toISOString().slice(0, 10);
      sendBody(res, 200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${type}-${stamp}.csv"`,
        'cache-control': 'no-store',
      }, csv);
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }

  // ---------- 搜索（功能1）----------
  if (method === 'GET' && url.pathname === '/api/search') {
    void handleSearch(db, url, res);
    return;
  }
  if (method === 'GET' && url.pathname === '/api/search/stream') {
    void handleSearchStream(db, url, res);
    return;
  }
  if (method === 'GET' && url.pathname === '/api/search/export') {
    const q = (url.searchParams.get('q') ?? '').trim();
    const kind = url.searchParams.get('kind') ?? 'all';
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    if (!q) {
      sendJson(res, 400, { error: 'q 不能为空' });
      return;
    }
    if (!SEARCH_KINDS.has(kind)) {
      sendJson(res, 400, { error: `kind 非法：${kind}` });
      return;
    }
    void (async () => {
      try {
        const { hits } = await retrieveForSearch(db, q, kind, limit);
        const items = buildSearchExport(db, hits);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        sendBody(res, 200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="search-${stamp}.json"`,
          'cache-control': 'no-store',
        }, JSON.stringify({ q, kind, count: items.length, items }, null, 2));
      } catch (e) {
        sendServerError(res, url.pathname, e);
      }
    })();
    return;
  }
  if (method === 'GET' && url.pathname === '/api/search/stats') {
    try {
      sendJson(res, 200, { index: indexStats(db), reindex: reindexState });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'POST' && url.pathname === '/api/search/reindex') {
    if (!requireAdmin(req, res)) return;
    startReindex(db);
    sendJson(res, 202, { started: true, state: reindexState });
    return;
  }

  // ---------- GitHub 摘要（功能3）----------
  if (method === 'POST' && url.pathname === '/api/github/enrich') {
    if (!requireAdmin(req, res)) return;
    void (async () => {
      try {
        const body = JSON.parse((await readBody(req)) || '{}') as { limit?: number; onlyMissing?: boolean };
        const limit = Math.min(200, Math.max(1, Number(body.limit) || 20));
        startGithubEnrich(db, limit, body.onlyMissing ?? true);
        sendJson(res, 202, { started: true, state: githubState });
      } catch (e) {
        sendServerError(res, url.pathname, e);
      }
    })();
    return;
  }
  if (method === 'GET' && url.pathname === '/api/github/status') {
    try {
      sendJson(res, 200, { state: githubState, stats: githubStats(db) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/github/list') {
    try {
      const limit = Math.min(100000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
      sendJson(res, 200, { list: githubList(db, limit), stats: githubStats(db) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  // 分页：一次只返回一页软件/协议，附带该页每行的摘要。
  if (method === 'GET' && url.pathname === '/api/software/page') {
    try {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const q = url.searchParams.get('q') ?? '';
      const domain = url.searchParams.get('domain') ?? '';
      const page = softwarePage(db, { offset, limit, q, domain });
      const rows = page.rows.map((r) => ({
        ...r,
        summary: githubGet(db, r.canonical),
        domainSummary: domainSummaryGet(db, r.canonical, domain),
      }));
      sendJson(res, 200, { rows, total: page.total, offset, limit });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/protocol/page') {
    try {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const q = url.searchParams.get('q') ?? '';
      const domain = url.searchParams.get('domain') ?? '';
      const page = protocolPage(db, { offset, limit, q, domain });
      const rows = page.rows.map((r) => ({
        ...r,
        summary: protocolGet(db, r.canonical),
        domainSummary: domainSummaryGet(db, r.canonical, domain),
      }));
      sendJson(res, 200, { rows, total: page.total, offset, limit });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/hardware/page') {
    try {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const q = url.searchParams.get('q') ?? '';
      const domain = url.searchParams.get('domain') ?? '';
      const page = hardwarePage(db, { offset, limit, q, domain });
      const rows = page.rows.map((r) => ({
        ...r,
        domainSummary: domainSummaryGet(db, r.canonical, domain),
      }));
      sendJson(res, 200, { rows, total: page.total, offset, limit });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/domains') {
    try {
      sendJson(res, 200, { domains: domainOptions(db) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/timeseries') {
    try {
      if (url.searchParams.get('mode') === 'run') {
        sendJson(res, 200, buildRunTimeseries(db));
        return;
      }
      const hours = Math.min(72, Math.max(1, Number(url.searchParams.get('hours') ?? 12) || 12));
      const bucketMinutes = Math.min(60, Math.max(1, Number(url.searchParams.get('bucket') ?? 10) || 10));
      sendJson(res, 200, buildTimeseries(db, hours, bucketMinutes));
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/domain-summary/status') {
    try {
      sendJson(res, 200, { stats: domainSummaryStats(db) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/github/get') {
    const canonical = url.searchParams.get('canonical') ?? '';
    if (!canonical) {
      sendJson(res, 400, { error: '缺 canonical 参数' });
      return;
    }
    try {
      sendJson(res, 200, { row: githubGet(db, canonical) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }

  // ---------- 协议摘要 ----------
  if (method === 'POST' && url.pathname === '/api/protocol/summarize') {
    if (!requireAdmin(req, res)) return;
    void (async () => {
      try {
        const body = JSON.parse((await readBody(req)) || '{}') as { limit?: number; onlyMissing?: boolean };
        const limit = Math.min(500, Math.max(1, Number(body.limit) || 20));
        startProtocolSummarize(db, limit, body.onlyMissing ?? true);
        sendJson(res, 202, { started: true, state: protocolState });
      } catch (e) {
        sendServerError(res, url.pathname, e);
      }
    })();
    return;
  }
  if (method === 'GET' && url.pathname === '/api/protocol/status') {
    try {
      sendJson(res, 200, { state: protocolState, stats: protocolStats(db) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/protocol/list') {
    try {
      const limit = Math.min(100000, Math.max(1, Number(url.searchParams.get('limit')) || 1000));
      sendJson(res, 200, { list: protocolList(db, limit), stats: protocolStats(db) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/protocol/get') {
    const canonical = url.searchParams.get('canonical') ?? '';
    if (!canonical) {
      sendJson(res, 400, { error: '缺 canonical 参数' });
      return;
    }
    try {
      sendJson(res, 200, { row: protocolGet(db, canonical) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'POST' && url.pathname === '/api/aggregator/enrich') {
    if (!requireAdmin(req, res)) return;
    void (async () => {
      try {
        const body = JSON.parse((await readBody(req)) || '{}') as { limit?: number; onlyMissing?: boolean };
        const limit = Math.min(1000, Math.max(1, Number(body.limit) || 20));
        startAggregatorSummarize(db, limit, body.onlyMissing ?? true);
        sendJson(res, 202, { started: true, state: aggregatorState });
      } catch (e) {
        sendServerError(res, url.pathname, e);
      }
    })();
    return;
  }
  if (method === 'GET' && url.pathname === '/api/aggregator/status') {
    try {
      sendJson(res, 200, { state: aggregatorState, stats: aggregatorSummaryStats(db) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/aggregator/get') {
    const u = url.searchParams.get('url') ?? '';
    if (!u) {
      sendJson(res, 400, { error: '缺 url 参数' });
      return;
    }
    try {
      sendJson(res, 200, { row: aggregatorGet(db, u) });
    } catch (e) {
      sendServerError(res, url.pathname, e);
    }
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

export function runServer(args: ServerArgs): ReturnType<typeof createServer> {
  const db = new Database(args.db);
  applySchema(db);
  // 问答等服务内 LLM 调用也落账 llm_spend（不限预算，只记账）。
  new BudgetLedger(db, 0).install();
  // 建好新功能所需的表（幂等）。
  ensureGithubTable(db);
  ensureProtocolTable(db);
  ensureAggregatorSummaryTable(db);
  // 启动即同步重建 FTS（快）。向量索引很吃 CPU，仅当库里为空时才后台构建一次
  // （结果落库 search_vec，跨重启复用）；数据更新后由前端「重建索引」按钮手动触发。
  try {
    rebuildFts(db, collectDocs(db));
    if (indexStats(db).vec === 0) startReindex(db);
  } catch (e) {
    console.error(pc.yellow(`[search] FTS 初始化失败: ${(e as Error).message}`));
  }

  // 增量 reindex 轮询：抽取/富集写入新数据后置脏，这里择机后台重建（向量层按 docHash 增量）。
  const reindexEveryMs = settings.SEARCH_REINDEX_INTERVAL_MS;
  let reindexTimer: ReturnType<typeof setInterval> | null = null;
  if (reindexEveryMs > 0) {
    reindexTimer = setInterval(() => {
      if (!reindexState.running && isSearchDirty(db)) startReindex(db);
    }, reindexEveryMs);
    reindexTimer.unref?.();
  }

  const server = createServer((req, res) => handleRequest(db, args.db, req, res));
  server.listen(args.port, args.host, () => {
    console.log(pc.bold(`\n=== 发现引擎看板 ===`));
    console.log(`DB ${args.db}`);
    console.log(pc.green(`  → http://${args.host === '0.0.0.0' ? 'localhost' : args.host}:${args.port}`));
    console.log(pc.dim('  Ctrl+C 退出'));
  });
  const close = (): void => {
    if (reindexTimer) clearInterval(reindexTimer);
    server.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  return server;
}

export function parseServerArgs(argv: string[]): ServerArgs {
  const a: ServerArgs = { db: settings.DB_PATH, port: 5173, host: '0.0.0.0' };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--port') a.port = parseNonNegInt(argv[++i], '--port');
    else if (t === '--host') a.host = parseRequiredString(argv[++i], '--host');
  }
  if (a.port < 1 || a.port > 65535) throw new ArgError('--port 必须在 1..65535');
  return a;
}

function main(): void {
  runServer(parseServerArgs(process.argv.slice(2)));
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  }
}
