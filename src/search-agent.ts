import { normalizeUrl, domainOf } from './normalize.js';
import { SerperSearch } from './retriever/serper-search.js';
import { audit } from './audit.js';
import { settings } from './config.js';
import type { Hit } from './models.js';

export interface SeedUrl {
  url: string;
  normalizedUrl: string;
  domain: string;
  title: string;
  snippet: string;
  score: number;
}

/**
 * 给定一批关键词，并发 Serper 检索 → 过滤黑名单域名 → 按规范化 URL 去重。
 * 不排序不筛选，按 Serper 返回 + 去重顺序返回（抓取就是抓取）。
 * score = Serper 返回的 Google 排名 position（仅供参考，不用于排序）。
 */
export async function retrieveAndRank(keywords: string[], _intentRaw?: string): Promise<SeedUrl[]> {
  const retriever = new SerperSearch();
  // 并发检索（SerperSearch 内部 pLimit 限并发=SERPER_CONCURRENCY）；Promise.all 保序
  const results = await Promise.all(
    keywords.map(async (q) => {
      try {
        const hits = await retriever.search(q);
        audit.logSearch({ iter: 0, query: q, hitCount: hits.length, sample: hits.slice(0, 3).map((h) => h.url) });
        return hits;
      } catch (e) {
        console.error(`[search-agent] 检索失败 [${q}]: ${(e as Error).message.split('\n')[0]}`);
        return [] as Hit[];
      }
    }),
  );
  const byUrl = new Map<string, { url: string; title: string; snippet: string; queries: Set<string>; position?: number }>();
  const blacklist = settings.BLACKLIST_DOMAINS;
  const isBlacklisted = (url: string) => {
    const dom = domainOf(url).toLowerCase();
    return blacklist.some((b) => dom === b || dom.endsWith('.' + b));
  };
  for (let i = 0; i < keywords.length; i++) {
    const q = keywords[i];
    for (const h of results[i]) {
      if (isBlacklisted(h.url)) continue; // 跳过黑名单域名（youtube/facebook/...）
      const nu = normalizeUrl(h.url);
      const ex = byUrl.get(nu);
      if (ex) {
        ex.queries.add(q);
        if (h.position && (!ex.position || h.position < ex.position)) ex.position = h.position;
      } else {
        byUrl.set(nu, { url: h.url, title: h.title, snippet: h.snippet, queries: new Set([q]), position: h.position });
      }
    }
  }

  return [...byUrl.values()].map((x) => ({
    url: x.url,
    normalizedUrl: normalizeUrl(x.url),
    domain: domainOf(x.url),
    title: x.title,
    snippet: x.snippet,
    score: x.position ?? 0,
  }));
}
