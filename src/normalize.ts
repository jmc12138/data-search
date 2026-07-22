import { createHash } from 'node:crypto';

/** 会从 URL 里剥掉的跟踪/会话参数。 */
const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'gclid', 'fbclid', 'msclkid', 'ref', 'referer', 'ref_src',
  '_hsenc', '_hsmi', 'igshid', 'mc_eid', 'mkt_tok', 'sessionid', 'sid',
  'spm', 'scm', 'pvid',
  'srsltid', // Google Shopping 跟踪参数
]);

/** URL 规范化（去重 key 的基础）。 */
export function normalizeUrl(raw: string, opts: { stripWww?: boolean } = {}): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.trim();
  }
  let host = u.hostname.toLowerCase();
  if (opts.stripWww !== false) host = host.replace(/^www\./, '');
  // u.port 已为默认端口剥离为 ''（URL 解析器行为）
  const portPart = u.port ? ':' + u.port : '';
  // 剥跟踪参数 + 排序
  const params = new URLSearchParams(u.searchParams);
  for (const k of [...params.keys()]) {
    if (TRACKING_PARAMS.has(k.toLowerCase())) params.delete(k);
  }
  params.sort();
  const search = params.toString();
  // 去尾部斜杠（保留根 /）
  let path = u.pathname.replace(/\/+$/, '') || '/';
  return `${u.protocol}//${host}${portPart}${path}${search ? '?' + search : ''}`;
}

export function urlHash(normalizedUrl: string): string {
  return createHash('sha1').update(normalizedUrl).digest('hex');
}

export function contentHash(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** 公共后缀被误当域名的脏数据（如 ne.jp）：不应作为独立站点节点参与匹配/建边。 */
const GENERIC_SLD = new Set(['co', 'ne', 'or', 'ac', 'go', 'gr', 'com', 'org', 'net', 'gov', 'edu', 'mil']);
export function isPublicSuffixLike(domain: string): boolean {
  const parts = domain.split('.');
  if (parts.length <= 1) return true;
  return parts.length === 2 && GENERIC_SLD.has(parts[0]) && parts[1].length <= 3;
}
