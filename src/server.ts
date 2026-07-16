import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { applySchema } from './storage/schema.js';
import { isMainModule } from './main-module.js';
import { buildSnapshot } from './dashboard/data.js';
import { DASHBOARD_HTML } from './dashboard/page.js';

type DB = InstanceType<typeof Database>;

/** snapshot 短 TTL 缓存：轮询间隔内复用，避免每次请求都跑十几条全表统计。 */
const SNAPSHOT_TTL_MS = 5000;
const snapshotCache = new Map<string, { at: number; body: string }>();

export interface ServerArgs {
  db: string;
  port: number;
  host: string;
}

/** 处理单个请求：/ 返回看板 HTML；/api/snapshot 返回聚合 JSON；其余 404。 */
export function handleRequest(db: DB, dbPath: string, req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(DASHBOARD_HTML);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/snapshot') {
    try {
      const recent = Number(url.searchParams.get('recent')) || 20;
      const cacheKey = `${dbPath}\u0000${recent}`;
      const cached = snapshotCache.get(cacheKey);
      let body: string;
      if (cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) {
        body = cached.body;
      } else {
        body = JSON.stringify({ ...buildSnapshot(db, { recent }), db: dbPath });
        snapshotCache.set(cacheKey, { at: Date.now(), body });
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'not found' }));
}

export function runServer(args: ServerArgs): ReturnType<typeof createServer> {
  const db = new Database(args.db);
  applySchema(db);
  const server = createServer((req, res) => handleRequest(db, args.db, req, res));
  server.listen(args.port, args.host, () => {
    console.log(pc.bold(`\n=== 发现引擎看板 ===`));
    console.log(`DB ${args.db}`);
    console.log(pc.green(`  → http://${args.host === '0.0.0.0' ? 'localhost' : args.host}:${args.port}`));
    console.log(pc.dim('  Ctrl+C 退出'));
  });
  const close = (): void => {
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
