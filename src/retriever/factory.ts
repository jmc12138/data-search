import { settings } from '../config.js';
import { SerperSearch } from './serper-search.js';
import { TavilySearch } from './tavily-search.js';
import type { Retriever } from './base.js';

/** 按 .env 的 SEARCH_PROVIDER 创建检索后端（serper 默认 / tavily）。 */
export function createRetriever(): Retriever {
  return settings.SEARCH_PROVIDER === 'tavily' ? new TavilySearch() : new SerperSearch();
}
