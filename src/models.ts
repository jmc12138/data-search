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

/** 业务注册表项（canonical + 别名 + 来源）。 */
export interface BusinessEntry {
  canonical: string;
  displayName: string;
  aliases: string[];
  source: 'seed' | 'discovered';
}
// 注：BusinessEntry/businesses 表已随 analyzer/eval 删除而废弃，保留类型定义供未来可能的业务归并用。
