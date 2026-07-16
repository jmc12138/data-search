import pLimit from 'p-limit';
import { settings } from '../config.js';
import type { Hit } from '../models.js';
import type { Retriever, SearchOptions } from './base.js';

interface SerperOrganic {
  link?: string;
  title?: string;
  snippet?: string;
  position?: number;
}

interface SerperKnowledgeGraph {
  title?: string;
  description?: string;
  website?: string;
  descriptionLink?: string;
}

interface SerperPaa {
  question?: string;
  title?: string;
  link?: string;
  snippet?: string;
}

export interface SerperResponse {
  organic?: SerperOrganic[];
  knowledgeGraph?: SerperKnowledgeGraph;
  peopleAlsoAsk?: SerperPaa[];
  relatedSearches?: Array<{ query?: string } | string>;
}

/** Serper 响应 → Hit[]：organic(自然结果) + knowledgeGraph(权威官网) + peopleAlsoAsk(相关问答)。
 *  纯函数，便于单测。organicCount 用于翻页判断（不含 kg/paa）。 */
export function parseSerperResponse(j: SerperResponse): { hits: Hit[]; organicCount: number } {
  const hits: Hit[] = [];
  const organic = (j.organic ?? []).filter((o) => o.link);
  for (const o of organic) {
    hits.push({ url: o.link!, title: o.title ?? '', snippet: o.snippet ?? '', position: o.position });
  }
  // 知识图谱：Google 认定的权威实体，website/descriptionLink 通常是官方主页
  const kg = j.knowledgeGraph;
  const kgUrl = kg?.website || kg?.descriptionLink;
  if (kg && kgUrl) {
    hits.push({ url: kgUrl, title: `[知识图谱] ${kg.title ?? ''}`, snippet: kg.description ?? '' });
  }
  // 人们还问：每个问题常带一个来源链接，往往是高质量相关页
  for (const pa of j.peopleAlsoAsk ?? []) {
    if (pa.link) {
      hits.push({ url: pa.link, title: `[问答] ${pa.question ?? pa.title ?? ''}`, snippet: pa.snippet ?? '' });
    }
  }
  return { hits, organicCount: organic.length };
}

/** Serper = Google 搜索结果 API。POST https://google.serper.dev/search
 *  除 organic(自然结果) 外，额外提取 knowledgeGraph(权威官网 URL) 和 peopleAlsoAsk(相关问答的链接)，
 *  两者与 organic 在同一响应里返回，不额外耗 credits。 */
export class SerperSearch implements Retriever {
  private limit = pLimit(settings.SERPER_CONCURRENCY > 0 ? settings.SERPER_CONCURRENCY : 3);

  async search(query: string, opts?: SearchOptions): Promise<Hit[]> {
    const pages = Math.max(1, opts?.pages ?? settings.SERPER_PAGES);
    const gl = opts?.gl ?? 'us';
    const hl = opts?.hl ?? 'en';
    const all: Hit[] = [];
    for (let p = 1; p <= pages; p++) {
      const { hits, organicCount } = await this.limit(async () => {
        const res = await fetch('https://google.serper.dev/search', {
          method: 'POST',
          signal: AbortSignal.timeout(30_000),
          headers: {
            'X-API-KEY': settings.SERPER_API_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ q: query, num: 100, page: p, gl, hl }),
        });
        if (!res.ok) {
          const body = await res.text();
          throw new Error(`Serper HTTP ${res.status}: ${body.slice(0, 200)}`);
        }
        const j = (await res.json()) as SerperResponse;
        return parseSerperResponse(j);
      });
      all.push(...hits);
      if (organicCount < 100) break; // organic 不足 100 → 没有更多结果，提前停
    }
    return all;
  }
}
