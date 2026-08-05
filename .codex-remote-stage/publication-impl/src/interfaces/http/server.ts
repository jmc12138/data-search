import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import pc from 'picocolors';
import { settings } from '../../config.js';
import { ArgError, parseNonNegInt, parseRequiredString } from '../../args.js';
import { closeDatabase, openReadOnlyDatabase, openWritableDatabase, type SqliteDatabase } from '../../storage/database.js';
import { BudgetLedger } from '../../llm/budget.js';
import { sendJson } from './response.js';
import { dispatch, type Route } from './router.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { chatRoutes } from './routes/chat.js';
import { searchRoutes } from './routes/search.js';
import { githubRoutes } from './routes/github.js';
import { protocolRoutes } from './routes/protocol.js';
import { aggregatorRoutes } from './routes/aggregator.js';

/** 全部路由表：按域分模块维护，此处只做拼装。 */
const ROUTES: readonly Route[] = [
  ...dashboardRoutes,
  ...chatRoutes,
  ...searchRoutes,
  ...githubRoutes,
  ...protocolRoutes,
  ...aggregatorRoutes,
];

export interface ServerArgs {
  db: string;
  runtimeDb: string;
  port: number;
  host: string;
}

export function safeRequestPath(rawUrl?: string): string {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost').pathname;
  } catch {
    return '[invalid-url]';
  }
}

/** 处理单个请求。 */
export function handleRequest(db: SqliteDatabase, dbPath: string, req: IncomingMessage, res: ServerResponse): void {
  const start = Date.now();
  const method = req.method ?? '?';
  const path = safeRequestPath(req.url);
  const logAccess = (): void => {
    const duration = Date.now() - start;
    console.log(`${method} ${path} ${res.statusCode} ${duration}ms`);
  };
  res.on('finish', logAccess);

  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (dispatch(ROUTES, { db, dbPath, req, res, url })) return;
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(`[server] ${method} ${path} 异常: ${(e as Error).stack ?? e}`);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else res.end();
  }
}

export function runServer(args: ServerArgs): ReturnType<typeof createServer> {
  const db = openReadOnlyDatabase(args.db);
  const runtimeDb = openWritableDatabase(args.runtimeDb, { rebuildDerived: false });
  const budgetLedger = new BudgetLedger(runtimeDb, 0);
  budgetLedger.install();

  const server = createServer((req, res) => handleRequest(db, args.db, req, res));
  server.listen(args.port, args.host, () => {
    console.log(pc.bold(`\n=== 发现引擎看板 ===`));
    console.log(`DB ${args.db}`);
    console.log(pc.green(`  → http://${args.host === '0.0.0.0' ? 'localhost' : args.host}:${args.port}`));
    console.log(pc.dim('  Ctrl+C 退出'));
  });
  const close = (): void => {
    server.close();
    budgetLedger.uninstall();
    closeDatabase(runtimeDb);
    closeDatabase(db);
    process.exit(0);
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  return server;
}

export function parseServerArgs(argv: string[]): ServerArgs {
  const a: ServerArgs = { db: settings.DB_PATH, runtimeDb: `${settings.DB_PATH}.web-runtime.db`, port: 8888, host: '0.0.0.0' };
  let runtimeDbExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') {
      a.db = parseRequiredString(argv[++i], '--db');
      if (!runtimeDbExplicit) a.runtimeDb = `${a.db}.web-runtime.db`;
    }
    else if (t === '--runtime-db') {
      a.runtimeDb = parseRequiredString(argv[++i], '--runtime-db');
      runtimeDbExplicit = true;
    }
    else if (t === '--port') a.port = parseNonNegInt(argv[++i], '--port');
    else if (t === '--host') a.host = parseRequiredString(argv[++i], '--host');
  }
  if (a.port < 1 || a.port > 65535) throw new ArgError('--port 必须在 1..65535');
  if (a.db === a.runtimeDb) throw new ArgError('--db 与 --runtime-db 必须指向不同文件');
  return a;
}
