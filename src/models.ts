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
