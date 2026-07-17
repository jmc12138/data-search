import { settings } from '../config.js';
import pRetry from 'p-retry';
import { fetch as undiciFetch } from 'undici';
import { crawlDispatcher } from './proxy.js';

export const USER_AGENT =
  'Mozilla/5.0 (compatible; DataSearchBot/0.1; +research; TypeScript/Node)';

export interface HttpResult {
  status: number;
  ok: boolean;
  contentType: string;
  finalUrl: string;
  buf: Buffer;
  /** 响应体超过 MAX_RESPONSE_BYTES 被截断（防止大文件吃满内存）。 */
  truncated: boolean;
}

/** 流式读取响应体，累计超过 cap 即停止（截断），避免把大文件整个读进内存。 */
async function readCapped(res: Response, cap: number): Promise<{ buf: Buffer; truncated: boolean }> {
  if (!res.body) {
    const b = Buffer.from(await res.arrayBuffer());
    return b.length > cap ? { buf: b.subarray(0, cap), truncated: true } : { buf: b, truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    if (total + chunk.length > cap) {
      chunks.push(chunk.subarray(0, cap - total));
      await reader.cancel().catch(() => {});
      return { buf: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(chunk);
    total += chunk.length;
  }
  return { buf: Buffer.concat(chunks), truncated: false };
}

/** 按 content-type 头 / <meta charset> 识别字符集解码，非 UTF-8（GB2312/Shift-JIS 等）不再乱码。 */
export function decodeBody(buf: Buffer, contentType: string): string {
  let charset = '';
  const m = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType);
  if (m) charset = m[1].toLowerCase();
  if (!charset) {
    // 头里没写 → 从 HTML 头部字节里嗅 <meta charset=...> / http-equiv content-type
    const head = buf.subarray(0, 4096).toString('latin1');
    const m2 = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
    if (m2) charset = m2[1].toLowerCase();
  }
  if (!charset || charset === 'utf-8' || charset === 'utf8' || charset === 'us-ascii') {
    return buf.toString('utf8');
  }
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    // 运行时不认识的编码 → 退回 UTF-8
    return buf.toString('utf8');
  }
}

/** 带 UA/超时/重定向的 GET，返回原始字节缓冲。 */
export async function httpGet(
  url: string,
  timeoutMs: number = settings.REQUEST_TIMEOUT * 1000,
): Promise<HttpResult> {
  return pRetry(
    async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = (await undiciFetch(url, {
          dispatcher: crawlDispatcher(),
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/xml,application/pdf,*/*;q=0.8',
            'Accept-Language': 'en,zh-CN;q=0.9',
          },
        })) as unknown as Response; // undici Response 与全局 Response 结构兼容（body/headers/arrayBuffer）
        // 5xx 与 429(限流) 重试；其余 4xx 直接返回不重试
        if (res.status >= 500 || res.status === 429) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`http ${res.status}`);
        }
        const { buf, truncated } = await readCapped(res, settings.MAX_RESPONSE_BYTES);
        return {
          status: res.status,
          ok: res.ok,
          contentType: res.headers.get('content-type') ?? '',
          finalUrl: res.url || url,
          buf,
          truncated,
        };
      } finally {
        clearTimeout(timer);
      }
    },
    { retries: settings.HTTP_RETRIES, minTimeout: 1_000 },
  );
}
