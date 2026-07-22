import pLimit from 'p-limit';
import { settings } from '../config.js';
import { noteSerperCall } from '../llm/usage.js';
import type { Hit } from '../models.js';
import type { Retriever, SearchOptions } from './base.js';

interface TavilyResult {
  url?: string;
  title?: string;
  content?: string;
}

export interface TavilyResponse {
  results?: TavilyResult[];
}

/** Tavily 响应 → Hit[]。纯函数，便于单测。 */
export function parseTavilyResponse(j: TavilyResponse): Hit[] {
  const hits: Hit[] = [];
  for (const [i, r] of (j.results ?? []).entries()) {
    if (!r.url) continue;
    hits.push({ url: r.url, title: r.title ?? '', snippet: r.content ?? '', position: i + 1 });
  }
  return hits;
}

/** 额度/鉴权失效类错误：401（key 无效）、432（套餐额度用尽）→ 摘除该 key。 */
function isKeyDead(status: number): boolean {
  return status === 401 || status === 432;
}

/** Tavily 搜索 API。POST https://api.tavily.com/search（Bearer 鉴权）。
 *  与 Serper 不同没有翻页概念：单次请求返回最多 max_results（≤20）条，
 *  basic 深度 1 credit / 次。多密钥随机轮询，额度用尽自动摘除。 */
export class TavilySearch implements Retriever {
  private keys: string[] = [...settings.TAVILY_API_KEYS];
  private limit = pLimit(
    (settings.TAVILY_CONCURRENCY > 0 ? settings.TAVILY_CONCURRENCY : 3) * Math.max(1, this.keys.length),
  );

  async search(query: string, opts?: SearchOptions): Promise<Hit[]> {
    const hits = await this.limit(() => this.searchOnce(query));
    // 无翻页：按 ~10 条/页折算等效页数，与 Serper 的 pages_fetched 口径可比
    opts?.onPagesFetched?.(Math.max(1, Math.ceil(hits.length / 10)));
    return hits;
  }

  private async searchOnce(query: string): Promise<Hit[]> {
    for (;;) {
      if (!this.keys.length) throw new Error('Tavily 所有密钥额度均已用尽');
      const key = this.keys[Math.floor(Math.random() * this.keys.length)];
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        signal: AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          search_depth: settings.TAVILY_SEARCH_DEPTH,
          max_results: settings.TAVILY_MAX_RESULTS,
        }),
      });
      if (!res.ok) {
        const body = await res.text();
        if (isKeyDead(res.status)) {
          this.keys = this.keys.filter((k) => k !== key);
          console.error(`Tavily 密钥 …${key.slice(-6)} 失效/额度用尽（HTTP ${res.status}），摘除（剩 ${this.keys.length} 个）`);
          continue; // 换下一个 key 重试同一请求
        }
        if (res.status === 429) continue; // 限速：随机换 key 重试
        throw new Error(`Tavily HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      noteSerperCall(); // 搜索 API 调用计数（与 Serper 共用同一计数器）
      const j = (await res.json()) as TavilyResponse;
      return parseTavilyResponse(j);
    }
  }
}
