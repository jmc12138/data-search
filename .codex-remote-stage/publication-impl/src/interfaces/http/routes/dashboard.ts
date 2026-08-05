import { settings } from '../../../config.js';
import type { SqliteDatabase } from '../../../storage/database.js';
import { buildSnapshot, buildTimeseries, buildRunTimeseries, exportCsv, softwarePage, protocolPage, hardwarePage, domainOptions, type ExportType } from '../../../dashboard/data.js';
import { getDashboardHtml } from '../../../dashboard/page.js';
import { buildRunReport, listPipelineRuns, renderRunReportMarkdown } from '../../../dashboard/run-report.js';
import { githubGetBatch } from '../../../github/enrich.js';
import { protocolGetBatch } from '../../../protocol/summary.js';
import { domainSummaryBatchGet, domainSummaryStats } from '../../../domain-summaries.js';
import { publicationStatus } from '../../../dashboard/publication.js';
import { sendBody, sendJson } from '../response.js';
import { queryInt, type Route, type RouteContext } from '../router.js';

const EXPORT_TYPES: ExportType[] = ['software', 'protocol', 'hardware', 'asset', 'aggregator'];

/** snapshot 短 TTL 缓存：轮询间隔内复用，避免每次请求都跑十几条全表统计。 */
const SNAPSHOT_TTL_MS = 5000;
const snapshotCache = new Map<string, { at: number; body: string }>();

function sendHome({ res }: RouteContext): void {
  sendBody(res, 200, { 'content-type': 'text/html; charset=utf-8' }, getDashboardHtml());
}

/** 三个分页端点共用的骨架：翻页参数 + 批量补挂摘要（消除 N+1）。 */
function sendPage<R extends { canonical: string }>(
  ctx: RouteContext,
  query: (db: SqliteDatabase, opts: { offset: number; limit: number; q?: string; domain?: string; port?: string }) => { rows: R[]; total: number },
  decorateBatch: (db: SqliteDatabase, canonicals: string[], domain: string) => Map<string, Record<string, unknown>>,
): void {
  const { db, url, res } = ctx;
  const limit = queryInt(url, 'limit', 50, 1, 200);
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const q = url.searchParams.get('q') ?? '';
  const domain = url.searchParams.get('domain') ?? '';
  const port = url.searchParams.get('port') ?? '';
  const page = query(db, { offset, limit, q, domain, port });
  const canonicals = page.rows.map((r) => r.canonical);
  const decorations = decorateBatch(db, canonicals, domain);
  const rows = page.rows.map((r) => ({ ...r, ...decorations.get(r.canonical) }));
  sendJson(res, 200, { rows, total: page.total, offset, limit });
}

export const dashboardRoutes: Route[] = [
  { method: 'GET', path: '/', handler: sendHome },
  { method: 'GET', path: '/index.html', handler: sendHome },
  {
    method: 'GET',
    path: '/api/publication',
    handler: ({ db, res }) => sendJson(res, 200, publicationStatus(db)),
  },
  {
    method: 'GET',
    path: '/api/snapshot',
    handler: ({ db, dbPath, url, res }) => {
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
    },
  },
  {
    method: 'GET',
    path: '/api/export',
    handler: ({ db, url, res }) => {
      const type = (url.searchParams.get('type') ?? '') as ExportType;
      if (!EXPORT_TYPES.includes(type)) {
        sendJson(res, 400, { error: `type 必须是 ${EXPORT_TYPES.join('|')}` });
        return;
      }
      const csv = exportCsv(db, type);
      const stamp = new Date().toISOString().slice(0, 10);
      sendBody(res, 200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${type}-${stamp}.csv"`,
        'cache-control': 'no-store',
      }, csv);
    },
  },
  // 分页：一次只返回一页软件/协议/硬件，附带该页每行的摘要。
  {
    method: 'GET',
    path: '/api/software/page',
    handler: (ctx) =>
      sendPage(ctx, softwarePage, (_db, canonicals, domain) => {
        const githubMap = githubGetBatch(_db, canonicals);
        const dsMap = domainSummaryBatchGet(_db, canonicals, domain);
        const out = new Map<string, Record<string, unknown>>();
        for (const c of canonicals) {
          out.set(c, { summary: githubMap.get(c) ?? null, domainSummary: dsMap.get(c) ?? null });
        }
        return out;
      }),
  },
  {
    method: 'GET',
    path: '/api/protocol/page',
    handler: (ctx) =>
      sendPage(ctx, protocolPage, (_db, canonicals, domain) => {
        const protoMap = protocolGetBatch(_db, canonicals);
        const dsMap = domainSummaryBatchGet(_db, canonicals, domain);
        const out = new Map<string, Record<string, unknown>>();
        for (const c of canonicals) {
          out.set(c, { summary: protoMap.get(c) ?? null, domainSummary: dsMap.get(c) ?? null });
        }
        return out;
      }),
  },
  {
    method: 'GET',
    path: '/api/hardware/page',
    handler: (ctx) =>
      sendPage(ctx, hardwarePage, (_db, canonicals, domain) => {
        const dsMap = domainSummaryBatchGet(_db, canonicals, domain);
        const out = new Map<string, Record<string, unknown>>();
        for (const c of canonicals) {
          out.set(c, { domainSummary: dsMap.get(c) ?? null });
        }
        return out;
      }),
  },
  {
    method: 'GET',
    path: '/api/domains',
    handler: ({ db, res }) => sendJson(res, 200, { domains: domainOptions(db) }),
  },
  {
    method: 'GET',
    path: '/api/timeseries',
    handler: ({ db, url, res }) => {
      if (url.searchParams.get('mode') === 'run') {
        sendJson(res, 200, buildRunTimeseries(db));
        return;
      }
      const hours = Math.min(72, Math.max(1, Number(url.searchParams.get('hours') ?? 12) || 12));
      const bucketMinutes = Math.min(60, Math.max(1, Number(url.searchParams.get('bucket') ?? 10) || 10));
      sendJson(res, 200, buildTimeseries(db, hours, bucketMinutes));
    },
  },
  {
    method: 'GET',
    path: '/api/domain-summary/status',
    handler: ({ db, res }) => sendJson(res, 200, { stats: domainSummaryStats(db) }),
  },
  // ---- 本轮产出报告（流水线/抽取 tab）----
  // 运行台账列表：供前端下拉选“看哪一轮”。
  {
    method: 'GET',
    path: '/api/pipeline-runs',
    handler: ({ db, url, res }) =>
      sendJson(res, 200, { runs: listPipelineRuns(db, queryInt(url, 'limit', 30, 1, 200)) }),
  },
  // 报告 JSON：run=latest|<run_id>；live=1 强制按时间窗现算（忽略跑完快照）。
  {
    method: 'GET',
    path: '/api/run-report',
    handler: ({ db, url, res }) => {
      const report = buildRunReport(db, {
        runId: url.searchParams.get('run') ?? undefined,
        minRelevance: settings.EXTRACT?.MIN_RELEVANCE ?? 0.5,
        preferSnapshot: url.searchParams.get('live') !== '1',
      });
      if (!report) {
        sendJson(res, 200, { report: null, hint: '还没有运行记录——跑一次 pipeline 后这里会出现本轮产出报告。' });
        return;
      }
      sendJson(res, 200, { report });
    },
  },
  // markdown 文档下载（与跑完落盘的 .md 同一份渲染口径）。
  {
    method: 'GET',
    path: '/api/run-report.md',
    handler: ({ db, url, res }) => {
      const report = buildRunReport(db, {
        runId: url.searchParams.get('run') ?? undefined,
        minRelevance: settings.EXTRACT?.MIN_RELEVANCE ?? 0.5,
        preferSnapshot: url.searchParams.get('live') !== '1',
      });
      if (!report) {
        sendJson(res, 404, { error: '无运行记录' });
        return;
      }
      const stamp = report.startedAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      sendBody(res, 200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="run-${stamp}.md"`,
        'cache-control': 'no-store',
      }, `${renderRunReportMarkdown(report).trimEnd()}\n`);
    },
  },
];
