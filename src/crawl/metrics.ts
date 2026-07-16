import type { FrontierSource } from '../frontier/frontier-store.js';

export type CrawlMode = 'focused' | 'bfs';

/** 聚焦爬虫运行指标。harvestRate = keep / fetched，是聚焦爬虫的核心验收指标。 */
export interface CrawlMetrics {
  mode: CrawlMode;
  fetched: number;
  ok: number;
  keep: number;
  asset: number;
  discovery: number;
  enqueued: number;
  blocked: number;
  /** 同域饱和跳过（done 超 PER_DOMAIN_CAP）。 */
  saturationSkipped: number;
  /** 处理异常/超时跳过（与饱和跳过分开计数，避免误标）。 */
  errorSkipped: number;
  /** 各来源贡献的 keep 页数（seed/outlink/…），衡量外链扩展的产出。 */
  keepBySource: Partial<Record<FrontierSource, number>>;
  /** 各深度的 fetched / keep，观察相关度随深度的衰减。 */
  byDepth: Record<number, { fetched: number; keep: number }>;
}

export function newMetrics(mode: CrawlMode): CrawlMetrics {
  return {
    mode,
    fetched: 0,
    ok: 0,
    keep: 0,
    asset: 0,
    discovery: 0,
    enqueued: 0,
    blocked: 0,
    saturationSkipped: 0,
    errorSkipped: 0,
    keepBySource: {},
    byDepth: {},
  };
}

export function harvestRate(m: CrawlMetrics): number {
  return m.fetched ? m.keep / m.fetched : 0;
}

/** 记录一次抓取结果（在主循环里调用）。 */
export function recordFetch(
  m: CrawlMetrics,
  info: { depth: number; source: FrontierSource; ok: boolean; keep: boolean; asset: boolean; discovery: boolean },
): void {
  m.fetched++;
  if (info.ok) m.ok++;
  const d = (m.byDepth[info.depth] ??= { fetched: 0, keep: 0 });
  d.fetched++;
  if (info.keep) {
    m.keep++;
    d.keep++;
    m.keepBySource[info.source] = (m.keepBySource[info.source] ?? 0) + 1;
  }
  if (info.asset) m.asset++;
  if (info.discovery) m.discovery++;
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/** 单次运行的可读指标。 */
export function formatMetrics(m: CrawlMetrics): string {
  const lines = [
    `模式 ${m.mode} | 抓取 ${m.fetched} (ok ${m.ok}) | keep ${m.keep} (资产 ${m.asset} / 发现 ${m.discovery})`,
    `harvest rate ${pct(harvestRate(m))} | 新入队 ${m.enqueued} | robots 拦 ${m.blocked} | 域饱和跳过 ${m.saturationSkipped} | 错误跳过 ${m.errorSkipped}`,
  ];
  const sources = Object.entries(m.keepBySource);
  if (sources.length) lines.push('keep 来源: ' + sources.map(([s, c]) => `${s}=${c}`).join(' '));
  const depths = Object.keys(m.byDepth).map(Number).sort((a, b) => a - b);
  if (depths.length) {
    lines.push('分深度 harvest: ' + depths.map((d) => {
      const x = m.byDepth[d];
      return `d${d}=${pct(x.fetched ? x.keep / x.fetched : 0)}(${x.keep}/${x.fetched})`;
    }).join(' '));
  }
  return lines.join('\n');
}

/** focused vs bfs 的 A/B 对照。 */
export function compareMetrics(focused: CrawlMetrics, bfs: CrawlMetrics): string {
  const hf = harvestRate(focused);
  const hb = harvestRate(bfs);
  const lift = hb ? (hf - hb) / hb : hf > 0 ? Infinity : 0;
  return [
    '=== A/B 对照 (focused vs bfs) ===',
    `focused: keep ${focused.keep}/${focused.fetched} = ${pct(hf)}`,
    `bfs    : keep ${bfs.keep}/${bfs.fetched} = ${pct(hb)}`,
    `harvest 提升: ${Number.isFinite(lift) ? pct(lift) : '∞'}`,
  ].join('\n');
}
