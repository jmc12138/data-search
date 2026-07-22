import type Database from 'better-sqlite3';
import { isPublicSuffixLike } from '../normalize.js';

type DB = InstanceType<typeof Database>;

/**
 * 聚合站「下钻」结构化事实：识别问句里点名的聚合站域名，沿关系图
 * aggregator --lists_software--> entity(软件) --instance_of<-- asset
 * 取出它聚合的软件/设备及其实例的频段/访问权限/在线分布，作为**可溯源的结构化事实**
 * 注入问答上下文。解决"从聚合站跳到它聚合的设备/数据"这类纯文档检索答不出的问题。
 *
 * 返回 null 表示问句未点名任何已知聚合站（走普通 RAG）。
 */
export function aggregatorDrilldown(db: DB, question: string): string | null {
  if (!tableExists(db, 'edges')) return null;
  const domain = matchAggregatorDomain(db, question);
  if (!domain) return null;
  return describeAggregator(db, domain);
}

/** 取问句里点名的已知聚合站：先按完整域名（最长优先避免子域误命中），
 * 再按域名主标签兑底（≥ 6 字符、词界匹配，如“receiverbook 收录了什么”）。 */
function matchAggregatorDomain(db: DB, question: string): string | null {
  const q = question.toLowerCase();
  const rows = db
    .prepare("SELECT domain, COUNT(*) pages FROM aggregators WHERE domain IS NOT NULL AND domain <> '' GROUP BY domain")
    .all() as Array<{ domain: string; pages: number }>;
  let hit: string | null = null;
  for (const { domain } of rows) {
    const d = domain.toLowerCase();
    if (isPublicSuffixLike(d)) continue;
    if (containsDomain(q, d) && (!hit || domain.length > hit.length)) hit = domain;
  }
  if (hit) return hit;
  let best: { domain: string; pages: number } | null = null;
  for (const r of rows) {
    const d = r.domain.toLowerCase();
    if (isPublicSuffixLike(d)) continue;
    for (const label of d.split('.').slice(0, -1)) {
      if (label.length < 6 || label === 'www') continue;
      if (containsDomain(q, label) && (!best || r.pages > best.pages)) best = r;
    }
  }
  return best ? best.domain : null;
}

/** 域名子串命中且两侧非域名延续字符（[a-z0-9.-]），避免 sdr.com 命中 xsdr.com.cn 之类。 */
function containsDomain(q: string, domain: string): boolean {
  const isDomainChar = (c: string): boolean => /[a-z0-9.-]/.test(c);
  let from = 0;
  for (;;) {
    const i = q.indexOf(domain, from);
    if (i < 0) return false;
    const before = i > 0 ? q[i - 1] : '';
    const after = i + domain.length < q.length ? q[i + domain.length] : '';
    if (!isDomainChar(before) && !isDomainChar(after)) return true;
    from = i + 1;
  }
}

interface SoftStat {
  canonical: string;
  category: string | null;
  description: string | null;
  purpose: string | null;
  instances: number;
  open: number;
  login: number;
  online: number;
  freqs: string[];
}

function describeAggregator(db: DB, domain: string): string {
  const types = db
    .prepare(
      "SELECT DISTINCT agg_type FROM aggregators WHERE domain=? AND agg_type IS NOT NULL AND agg_type <> ''",
    )
    .all(domain) as Array<{ agg_type: string }>;
  // 站点级视图（sites）：把同域名多页面合并成一条站点记录，页面数/条目数直接读，
  // 不再各处重复 GROUP BY domain 的 MAX/COUNT 拼装。listed_count_max=单页最大登记数，
  // listed_count_sum=各页登记数之和（页面互不重叠时才近似全站总量，故仅作参考）。
  const listed = db
    .prepare(
      'SELECT page_count pages, listed_count_max lc_max, listed_count_sum lc_sum FROM sites WHERE domain=?',
    )
    .get(domain) as { pages: number; lc_max: number | null; lc_sum: number | null } | undefined
    ?? { pages: 1, lc_max: null, lc_sum: null };
  const summ = db
    .prepare(
      `SELECT pe.summary s FROM aggregators a JOIN page_extractions pe ON pe.url_hash=a.url_hash
       WHERE a.domain=? AND pe.summary IS NOT NULL AND pe.summary <> ''
       ORDER BY length(pe.summary) DESC LIMIT 1`,
    )
    .get(domain) as { s: string } | undefined;

  const softs = db
    .prepare(
      `SELECT e.entity_id, e.canonical, e.category, e.description, e.purpose
         FROM edges g JOIN entities e ON e.entity_id=g.dst_id
        WHERE g.src_kind='aggregator' AND g.src_id=? AND g.rel='lists_software' AND g.dst_kind='entity'`,
    )
    .all(domain) as Array<{ entity_id: string; canonical: string; category: string | null; description: string | null; purpose: string | null }>;

  const stats: SoftStat[] = softs.map((s) => {
    const agg = db
      .prepare(
        `SELECT COUNT(*) n,
                SUM(CASE WHEN ai.access='open'  THEN 1 ELSE 0 END) open,
                SUM(CASE WHEN ai.access='login' THEN 1 ELSE 0 END) login,
                SUM(CASE WHEN ai.online_status='online' THEN 1 ELSE 0 END) online
           FROM edges g JOIN asset_instances ai ON ai.instance_id=g.src_id
          WHERE g.rel='instance_of' AND g.src_kind='asset' AND g.dst_kind='entity' AND g.dst_id=?`,
      )
      .get(s.entity_id) as { n: number; open: number | null; login: number | null; online: number | null };
    const freqRows = db
      .prepare(
        `SELECT DISTINCT ai.freq_bands f
           FROM edges g JOIN asset_instances ai ON ai.instance_id=g.src_id
          WHERE g.rel='instance_of' AND g.src_kind='asset' AND g.dst_kind='entity' AND g.dst_id=?
            AND ai.freq_bands IS NOT NULL AND ai.freq_bands <> '' AND ai.freq_bands <> '[]'
          LIMIT 40`,
      )
      .all(s.entity_id) as Array<{ f: string }>;
    return {
      canonical: s.canonical,
      category: s.category,
      description: s.description,
      purpose: s.purpose,
      instances: agg.n,
      open: agg.open ?? 0,
      login: agg.login ?? 0,
      online: agg.online ?? 0,
      freqs: summarizeFreqs(freqRows.map((r) => r.f)),
    };
  });

  // 精确实例：该聚合站 listed_endpoints 实际挂钩到的实例（aggregates 边），比软件级更可信。
  const precise = db
    .prepare(
      `SELECT COUNT(*) n,
              SUM(CASE WHEN ai.access='open'  THEN 1 ELSE 0 END) open,
              SUM(CASE WHEN ai.access='login' THEN 1 ELSE 0 END) login,
              SUM(CASE WHEN ai.online_status='online' THEN 1 ELSE 0 END) online
         FROM edges g JOIN asset_instances ai ON ai.instance_id=g.dst_id
        WHERE g.src_kind='aggregator' AND g.src_id=? AND g.rel='aggregates' AND g.dst_kind='asset'`,
    )
    .get(domain) as { n: number; open: number | null; login: number | null; online: number | null };
  const preciseFreqs = precise.n > 0
    ? (db
        .prepare(
          `SELECT DISTINCT ai.freq_bands f
             FROM edges g JOIN asset_instances ai ON ai.instance_id=g.dst_id
            WHERE g.src_kind='aggregator' AND g.src_id=? AND g.rel='aggregates' AND g.dst_kind='asset'
              AND ai.freq_bands IS NOT NULL AND ai.freq_bands <> '' AND ai.freq_bands <> '[]' LIMIT 40`,
        )
        .all(domain) as Array<{ f: string }>)
    : [];

  const lines: string[] = [];
  lines.push(`【结构化事实（来自关系图，可溯源，非模型推测）· 聚合站 ${domain}】`);
  if (types.length) lines.push(`- 类型：${types.map((t) => t.agg_type).join('、')}`);
  if (listed.pages > 1) lines.push(`- 库中收录该站页面 ${listed.pages} 个（以下为全站合并视图）`);
  if (listed.lc_max && listed.lc_max > 0) lines.push(`- 页面登记条目数：单页最多约 ${listed.lc_max}`);
  if (summ?.s) lines.push(`- 站点简介：${summ.s.slice(0, 300)}`);

  if (precise.n > 0) {
    const open = precise.open ?? 0;
    const login = precise.login ?? 0;
    lines.push(
      `- 本站实际收录的实例（按登记端点精确匹配，共 ${precise.n} 个）：访问权限 开放(open) ${open}、需登录(login) ${login}、未知 ${precise.n - open - login}；在线 ${precise.online ?? 0}`,
    );
    const pf = summarizeFreqs(preciseFreqs.map((r) => r.f));
    if (pf.length) lines.push(`    常见频段：${pf.join(' / ')}`);
  }

  if (stats.length) {
    lines.push(`- 聚合的软件/设备（关系图中共 ${stats.length} 种）：`);
    for (const s of stats) {
      const parts = [`  · ${s.canonical}${s.category ? `（${s.category}）` : ''}`];
      // 优先展示结构化 purpose（Q「这些数据/软件有什么用」可溯源）；无则退 description。
      const useText = s.purpose || s.description;
      if (useText) parts.push(`：${useText.slice(0, 80)}`);
      lines.push(parts.join(''));
      if (s.instances > 0) {
        // 软件级数字是「该软件全库已知实例」而非本聚合站独占，措辞明确避免误导。
        lines.push(
          `    该软件全库已知实例 ${s.instances} 个（非本站独占）；访问权限：开放(open) ${s.open}、需登录(login) ${s.login}、未知 ${s.instances - s.open - s.login}；在线 ${s.online}`,
        );
        if (s.freqs.length) lines.push(`    常见频段：${s.freqs.join(' / ')}`);
      } else {
        lines.push('    库中暂无该软件的活体实例记录');
      }
    }
  } else if (precise.n === 0) {
    lines.push('- 关系图中暂未挂接到具体软件/设备（该聚合站可能仅登记了名录，未解析出所聚合软件）。');
  }

  return lines.join('\n');
}

/** 频段字符串去重、取前若干条（原样保留，如 "1.8-30 MHz"/"HF 0-30 MHz"）。 */
function summarizeFreqs(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    let vals: string[] = [];
    try {
      const arr = JSON.parse(r) as unknown;
      if (Array.isArray(arr)) vals = arr.filter((x): x is string => typeof x === 'string');
    } catch {
      vals = [r];
    }
    for (const v of vals) {
      const t = v.trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
      if (out.length >= 8) return out;
    }
  }
  return out;
}

function tableExists(db: DB, name: string): boolean {
  const row = db
    .prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name=?")
    .get(name) as { c: number };
  return row.c > 0;
}
