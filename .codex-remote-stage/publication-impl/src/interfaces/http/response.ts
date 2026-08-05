import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import pc from 'picocolors';
import { settings } from '../../config.js';

export function sendBody(res: ServerResponse, code: number, headers: Record<string, string>, body: string): void {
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

export function sendJson(res: ServerResponse, code: number, obj: unknown): void {
  sendBody(res, code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(obj));
}

export function sendServerError(res: ServerResponse, where: string, error: unknown): void {
  console.error(pc.red(`[server] ${where} 处理失败: ${(error as Error).stack ?? String(error)}`));
  sendJson(res, 500, { error: '服务器内部错误' });
}

export function requireAdmin(req: IncomingMessage, res: ServerResponse): boolean {
  const token = settings.ADMIN_TOKEN;
  if (!token) return true;
  const auth = String(req.headers['authorization'] ?? '');
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (match && match[1] === token) return true;
  sendJson(res, 401, { error: '未授权：需要有效的管理令牌' });
  return false;
}

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
