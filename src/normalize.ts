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

/* ---------------- 端点(实例) 验证/归一 ---------------- */

const IP_PORT_RE = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/;
// 私网 / 回环 / 链路本地 / 文档保留段 —— 不算真实公网端点
const NON_PUBLIC_IP = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^192\.0\.2\./,
  /^198\.51\.100\./,
  /^203\.0\.113\./,
  /^0\./,
];

/** 是否真实可公网访问的端点：合法 IP:port(非保留段) 或 http(s) URL。 */
export function isPublicEndpoint(ep: string): boolean {
  const s = ep.trim();
  const m = s.match(IP_PORT_RE);
  if (m) {
    const [, ip, port] = m;
    const p = Number(port);
    if (p < 1 || p > 65535) return false;
    if (ip.split('.').some((o) => Number(o) > 255)) return false;
    return !NON_PUBLIC_IP.some((re) => re.test(ip));
  }
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    return !!h && h !== 'localhost' && !NON_PUBLIC_IP.some((re) => re.test(h));
  } catch {
    return false;
  }
}

/** 端点归一 key（去协议/路径，留 host:port），用于去重。 */
export function normalizeEndpoint(ep: string): string {
  const s = ep.trim();
  const m = s.match(IP_PORT_RE);
  if (m) return `${m[1]}:${Number(m[2])}`;
  try {
    const u = new URL(s);
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.port ? ':' + u.port : ''}`;
  } catch {
    return s.toLowerCase();
  }
}

/* ---------------- 实体归并 ---------------- */

const ENTITY_ALIASES: Record<string, string> = {
  'kiwi sdr': 'kiwisdr', 'kiwi-sdr': 'kiwisdr', 'kiwisdr': 'kiwisdr',
  'openwebrx': 'openwebrx', 'open web rx': 'openwebrx', 'openwebrx+': 'openwebrx',
  'sdr sharp': 'sdrsharp', 'sdr#': 'sdrsharp', 'sdrsharp': 'sdrsharp', 'sdr#sharp': 'sdrsharp',
  'rtlsdr': 'rtlsdr', 'rtl sdr': 'rtlsdr', 'rtl-sdr': 'rtlsdr', 'rtl2832u': 'rtlsdr',
  'hackrf one': 'hackrf', 'hackrf': 'hackrf', 'hackrf pro': 'hackrf',
  'rx888': 'rx888', 'rx-888': 'rx888', 'rx 888': 'rx888', 'web888': 'rx888',
  'usrp': 'usrp', 'airspy': 'airspy',
  'dump1090': 'dump1090', 'tar1090': 'tar1090', 'piaware': 'piaware', 'piaware2': 'piaware',
};

export function canonicalizeEntity(name: string): { canonical: string } {
  const lower = name.toLowerCase().trim();
  if (ENTITY_ALIASES[lower]) return { canonical: ENTITY_ALIASES[lower] };
  const compact = lower.replace(/[\s\-_.#]+/g, '').replace(/[^a-z0-9一-龥]/g, '');
  return { canonical: compact || lower };
}
