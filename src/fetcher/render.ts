import { chromium, type Browser } from 'playwright';
import { extract } from './extract.js';
import { USER_AGENT } from './http.js';
import { crawlProxyServer } from './proxy.js';
import { contentHash } from '../normalize.js';
import { settings } from '../config.js';
import type { Page } from '../models.js';

let _browser: Browser | null = null;

async function browser(): Promise<Browser> {
  if (!_browser) {
    const server = crawlProxyServer();
    _browser = await chromium.launch({ headless: true, proxy: server ? { server } : undefined });
  }
  return _browser;
}

/** 进程结束前关闭浏览器，释放资源。 */
export async function closeBrowser(): Promise<void> {
  if (_browser) {
    await _browser.close().catch(() => {});
    _browser = null;
  }
}

export interface RenderResult {
  page: Page;
  /** 全页 JPEG 截图；渲染/截图失败时为 null。 */
  screenshot: Buffer | null;
}

/**
 * 用 Playwright(Chromium) 真实渲染 URL：等 JS 执行 → 取渲染后 HTML → 抽正文/外链 → 全页
 * JPEG 截图。解决静态 fetch 抓不到 JS 渲染内容（如 kiwisdr.com/public 实例列表）的问题。
 * 失败不抛，返回 skipped Page + null 截图。
 */
export async function renderPage(
  url: string,
  opts: { timeoutMs?: number; screenshot?: boolean; waitMs?: number } = {},
): Promise<RenderResult> {
  const timeoutMs = opts.timeoutMs ?? settings.RENDER_TIMEOUT_MS;
  const base: Page = {
    url,
    fetchedAt: new Date().toISOString(),
    title: '',
    text: '',
    outboundLinks: [],
    contentHash: '',
    status: 'skipped',
  };

  const b = await browser();
  const ctx = await b.newContext({
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 1800 },
    locale: 'en-US',
  });
  const pg = await ctx.newPage();
  try {
    let resp;
    try {
      resp = await pg.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      // 再等网络静默（独立上限），让 JS 渲染完；超时无妨，取当前 DOM
      try {
        await pg.waitForLoadState('networkidle', { timeout: settings.RENDER_NETWORKIDLE_MS });
      } catch {
        /* networkidle 超时不致命 */
      }
      // 额外等待：给 JS 动态加载的内容(实例列表等)时间出现
      if (opts.waitMs && opts.waitMs > 0) {
        try {
          await pg.waitForTimeout(opts.waitMs);
        } catch {
          /* 等待被中断不致命 */
        }
      }
    } catch (e) {
      return {
        page: { ...base, skipReason: `render goto: ${(e as Error).message.split('\n')[0].slice(0, 200)}` },
        screenshot: null,
      };
    }

    if (resp && resp.status() >= 400) {
      return { page: { ...base, httpStatus: resp.status(), skipReason: `http ${resp.status()}` }, screenshot: null };
    }

    const finalUrl = pg.url();
    const ct = (resp?.headers()['content-type'] ?? '').toLowerCase();
    // 渲染路径只该处理 HTML/XML/text：PDF、二进制等交回静态抓取的类型分流，不当 HTML 抽正文。
    if (ct && !(ct.includes('html') || ct.includes('xml') || ct.includes('text'))) {
      return {
        page: { ...base, httpStatus: resp?.status(), contentType: ct, skipReason: `render content-type ${ct}` },
        screenshot: null,
      };
    }
    const html = await pg.content();
    const ext = extract(html, finalUrl);

    let screenshot: Buffer | null = null;
    if (opts.screenshot !== false) {
      try {
        // JPEG q60：长页全屏截图体积/内存比 PNG 小一个量级，审计核对足够。
        screenshot = await pg.screenshot({ fullPage: true, type: 'jpeg', quality: 60 });
      } catch {
        /* 截图失败不致命 */
      }
    }

    return {
      page: {
        url,
        finalUrl,
        httpStatus: resp?.status(),
        contentType: ct,
        title: ext.title,
        text: ext.text,
        rawHtml: html,
        outboundLinks: ext.outboundLinks,
        contentHash: contentHash(ext.text),
        fetchedAt: new Date().toISOString(),
        status: 'ok',
      },
      screenshot,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}
