import type { Page, Entity } from '../models.js';

export interface Store {
  init(): void;
  hasFreshPage(urlHash: string, ttlHours: number): boolean;
  upsertPage(p: Page, normalizedUrl: string, domain: string, rawHtmlPath?: string): void;
  /** 用 JS 渲染后的正文/标题回写已有页面（不动 raw_html_path/domain），统一 DB 为唯一数据源。 */
  updateRenderedPage(normalizedUrl: string, p: Page): void;
  storeEntities(urlHash: string, entities: Entity[]): void;
  upsertKeyTarget(urlHash: string, reason: string, score: number): void;
  bumpDomain(domain: string, fields: { entities?: number; links?: number; pages?: number }): void;
  insertLinks(urlHash: string, links: Array<{ url: string; anchor: string; rel?: string; weight?: number }>): void;
  /** 这些域名的页面的真实外链（去重），供 phase2 嗅探。 */
  outboundLinksFromDomains(domains: string[], limit?: number): Array<{ url: string; anchor: string; fromDomain: string }>;
  entitiesByBusiness(): Map<string, Entity[]>;
  pageStats(): { pages: number; ok: number; skipped: number; entities: number; domains: number };
}
