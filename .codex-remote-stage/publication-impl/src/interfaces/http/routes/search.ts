import type { ServerResponse } from 'node:http';
import type { SqliteDatabase } from '../../../storage/database.js';
import { clearSearchDirty } from '../../../storage/index-state.js';
import {
  keywordSearch,
  vectorSearch,
  rebuildFts,
  collectDocs,
  rebuildVec,
  indexStats,
  type SearchHit,
} from '../../../search/store.js';
import { hybridSearch, agenticSearch, retrieveForSearch, answerStream, buildSearchExport } from '../../../search/agent.js';
import { sendBody, sendJson, sendServerError } from '../response.js';
import { BackgroundJob } from '../background-job.js';
import { queryInt, type Route } from '../router.js';

export const SEARCH_KINDS = new Set(['all', 'software', 'protocol', 'hardware', 'asset', 'aggregator']);

/** 向量重建任务；结果只有两个计数，历史 API 里是平铺形状（见 reindexView）。 */
export const reindexJob = new BackgroundJob<{ fts: number; vec: number }>();

/** 后台重建向量索引（FTS 已同步建好）；BGE 不可用则记录错误。 */
export function startReindex(db: SqliteDatabase): void {
  reindexJob.start(async (update) => {
    const docs = collectDocs(db);
    const fts = rebuildFts(db, docs);
    update({ fts, vec: reindexJob.state.stats?.vec ?? 0 }); // FTS 完成即对轮询可见，vec 沿用上一轮值
    const vec = await rebuildVec(db, docs);
    clearSearchDirty(db); // 索引已跟上最新数据
    return { fts, vec };
  });
}

/** 兼容历史响应形状：reindex 状态平铺 fts/vec，而非嵌套在 stats 里。 */
function reindexView(): { running: boolean; startedAt: string; fts: number; vec: number; error: string; at: string } {
  const s = reindexJob.state;
  return { running: s.running, startedAt: s.startedAt, fts: s.stats?.fts ?? 0, vec: s.stats?.vec ?? 0, error: s.error, at: s.at };
}

async function handleSearch(db: SqliteDatabase, url: URL, res: ServerResponse): Promise<void> {
  const q = (url.searchParams.get('q') ?? '').trim();
  const mode = url.searchParams.get('mode') ?? 'keyword';
  const kind = url.searchParams.get('kind') ?? 'all';
  const limit = queryInt(url, 'limit', 20, 1, 50);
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
async function handleSearchStream(db: SqliteDatabase, url: URL, res: ServerResponse): Promise<void> {
  const q = (url.searchParams.get('q') ?? '').trim();
  const kind = url.searchParams.get('kind') ?? 'all';
  const limit = queryInt(url, 'limit', 30, 1, 50);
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

export const searchRoutes: Route[] = [
  { method: 'GET', path: '/api/search', handler: ({ db, url, res }) => handleSearch(db, url, res) },
  { method: 'GET', path: '/api/search/stream', handler: ({ db, url, res }) => handleSearchStream(db, url, res) },
  {
    method: 'GET',
    path: '/api/search/export',
    handler: async ({ db, url, res }) => {
      const q = (url.searchParams.get('q') ?? '').trim();
      const kind = url.searchParams.get('kind') ?? 'all';
      const limit = queryInt(url, 'limit', 50, 1, 1000);
      if (!q) return sendJson(res, 400, { error: 'q 不能为空' });
      if (!SEARCH_KINDS.has(kind)) return sendJson(res, 400, { error: `kind 非法：${kind}` });
      const { hits } = await retrieveForSearch(db, q, kind, limit);
      const items = buildSearchExport(db, hits);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      sendBody(res, 200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="search-${stamp}.json"`,
        'cache-control': 'no-store',
      }, JSON.stringify({ q, kind, count: items.length, items }, null, 2));
    },
  },
  {
    method: 'GET',
    path: '/api/search/stats',
    handler: ({ db, res }) => sendJson(res, 200, { index: indexStats(db), reindex: reindexView() }),
  },
  {
    method: 'POST',
    path: '/api/search/reindex',
    admin: true,
    handler: ({ res }) => {
      sendJson(res, 409, { started: false, error: 'Web 只读部署不负责写索引，请运行 Publisher 维护索引' });
    },
  },
];
