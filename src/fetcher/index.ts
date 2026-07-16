import { contentHash } from '../normalize.js';
import type { Page } from '../models.js';
import { httpGet, decodeBody } from './http.js';
import { extract } from './extract.js';
import { extractPdf } from './pdf.js';

/** 取错误消息首行并截断，用于 skip_reason（避免整段堆栈污染记录）。 */
function briefError(e: unknown, max: number): string {
  return (e as Error).message.split('\n')[0].slice(0, max);
}

/** 抓取单个 URL → Page（ok 或 skipped）。失败不抛，记 skip_reason。 */
export async function fetchPage(url: string): Promise<Page> {
  const fetchedAt = new Date().toISOString();
  const base: Page = {
    url,
    fetchedAt,
    title: '',
    text: '',
    outboundLinks: [],
    contentHash: '',
    status: 'skipped',
  };

  let res;
  try {
    res = await httpGet(url);
  } catch (e) {
    return { ...base, skipReason: `fetch: ${briefError(e, 200)}` };
  }

  if (res.status >= 400) {
    return { ...base, httpStatus: res.status, skipReason: `http ${res.status}` };
  }

  const ct = res.contentType.toLowerCase();

  // 大文件被截断的二进制/PDF：数据不完整，直接 skip 免得半截解析出垃圾
  if (res.truncated && !(ct.includes('html') || ct.includes('xml') || ct.includes('text'))) {
    return { ...base, httpStatus: res.status, contentType: ct, skipReason: 'response too large (truncated)' };
  }

  // PDF
  if (ct.includes('pdf') || url.toLowerCase().endsWith('.pdf')) {
    if (res.truncated) return { ...base, httpStatus: res.status, contentType: ct, skipReason: 'pdf too large (truncated)' };
    try {
      const text = await extractPdf(res.buf);
      if (!text) return { ...base, httpStatus: res.status, contentType: ct, skipReason: 'empty/scanned pdf' };
      return pageOk(url, res, ct, text, '', []);
    } catch (e) {
      return { ...base, httpStatus: res.status, contentType: ct, skipReason: `pdf: ${briefError(e, 160)}` };
    }
  }

  // 非 HTML/XML/text 直接 skip
  if (!(ct.includes('html') || ct.includes('xml') || ct.includes('text') || ct === '')) {
    return { ...base, httpStatus: res.status, contentType: ct, skipReason: `content-type ${ct}` };
  }

  const html = decodeBody(res.buf, res.contentType);
  const ext = extract(html, res.finalUrl || url);
  return pageOk(url, res, ct, ext.text, ext.title, ext.outboundLinks, html);
}

function pageOk(
  url: string,
  res: { status: number; finalUrl: string; contentType: string },
  contentType: string,
  text: string,
  title: string,
  outboundLinks: Page['outboundLinks'],
  rawHtml = '',
): Page {
  return {
    url,
    finalUrl: res.finalUrl,
    httpStatus: res.status,
    contentType,
    title,
    text,
    rawHtml,
    outboundLinks,
    contentHash: contentHash(text),
    fetchedAt: new Date().toISOString(),
    status: 'ok',
  };
}
