/** 实体分类（器/网/云）。v1 不含 instance。 */
export type EntityKind =
  | 'business'
  | 'software'
  | 'hardware'
  | 'aggregator'
  | 'site'
  | 'service';

/** 检索后端返回的单条命中。 */
export interface Hit {
  url: string;
  title: string;
  snippet: string;
  position?: number;
}

/** 页面里的真实外链（从 DOM a[href] 提取）。 */
export interface OutLink {
  url: string;
  anchor: string;
  rel?: string;
}

/** fetcher 产出的页面。 */
export interface Page {
  url: string;
  finalUrl?: string;
  httpStatus?: number;
  contentType?: string;
  title: string;
  text: string;
  rawHtml?: string;
  outboundLinks: OutLink[];
  contentHash: string;
  fetchedAt: string;
  status: 'ok' | 'skipped';
  skipReason?: string;
}

/** 结构化实体（器/网/云）。 */
export interface Entity {
  kind: EntityKind;
  name: string;
  canonical: string;
  aliases?: string[];
  businessCanonical?: string;
  attrs?: Record<string, unknown>;
  relevance: number;
  evidence?: string;
}

/** analyzer 对每条真实外链的打分（不生成新 URL）。 */
export interface LinkScore {
  url: string;
  score: number;
  why?: string;
}

/** 单页分析结果。 */
export interface Analysis {
  relevance: number;
  businesses: Array<{ name: string; canonical: string }>;
  device: { software: Entity[]; hardware: Entity[] };
  net: { aggregator: Entity[]; site: Entity[] };
  cloud: { service: Entity[] };
  linkScores: LinkScore[];
  keyTarget: boolean;
  matchedFilters: string[];
  truncated?: boolean;
}

export interface AttributeFilter {
  type: string;
  value: unknown;
}

/** NL 查询解析为的结构化意图。 */
export interface QueryIntent {
  raw: string;
  domainTerms: string[];
  searchPhrases: string[];
  attributeFilters: AttributeFilter[];
  businessHints: string[];
  implHints: string[];
}

/** 业务注册表项（canonical + 别名 + 来源）。 */
export interface BusinessEntry {
  canonical: string;
  displayName: string;
  aliases: string[];
  source: 'seed' | 'discovered';
}
// 注：BusinessEntry/businesses 表已随 analyzer/eval 删除而废弃，保留类型定义供未来可能的业务归并用。
