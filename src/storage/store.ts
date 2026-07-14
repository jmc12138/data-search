import type { Page } from '../models.js';

export interface Store {
  init(): void;
  hasFreshPage(urlHash: string, ttlHours: number): boolean;
  hashOf(normalizedUrl: string): string;
  statusOf(urlHash: string): string | undefined;
  upsertPage(p: Page, normalizedUrl: string, domain: string, rawHtmlPath?: string): void;
  /** 用 JS 渲染后的正文/标题回写已有页面（不动 raw_html_path/domain），统一 DB 为唯一数据源。 */
  updateRenderedPage(normalizedUrl: string, p: Page): void;
  insertLinks(urlHash: string, links: Array<{ url: string; anchor: string; rel?: string; weight?: number }>): void;
  pageStats(): { pages: number; ok: number; skipped: number; domains: number };
  close(): void;
}
