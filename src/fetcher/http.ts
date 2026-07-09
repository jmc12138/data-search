import { settings } from '../config.js';
import pRetry from 'p-retry';

export const USER_AGENT =
  'Mozilla/5.0 (compatible; DataSearchBot/0.1; +research; TypeScript/Node)';

export interface HttpResult {
  status: number;
  ok: boolean;
  contentType: string;
  finalUrl: string;
  buf: Buffer;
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
        const res = await fetch(url, {
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/xml,application/pdf,*/*;q=0.8',
            'Accept-Language': 'en,zh-CN;q=0.9',
          },
        });
        if (res.status >= 500) throw new Error(`http ${res.status}`); // 5xx 重试；4xx 直接返回不重试
        const buf = Buffer.from(await res.arrayBuffer());
        return {
          status: res.status,
          ok: res.ok,
          contentType: res.headers.get('content-type') ?? '',
          finalUrl: res.url || url,
          buf,
        };
      } finally {
        clearTimeout(timer);
      }
    },
    { retries: settings.HTTP_RETRIES, minTimeout: 1_000 },
  );
}
