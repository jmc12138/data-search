import { completeDeepseek, completeDeepseekWebSearch, MODEL_FLASH, parseJsonLoose } from '../llm.js';
import { BudgetExceededError } from '../llm/budget.js';
import { stripFences } from '../classification/prompt.js';
import { hiddenCanonicalClause, hiddenEntityClause } from '../review/hidden.js';

import type { SqliteDatabase as DB } from '../storage/database.js';

/** 软件摘要结果（flash 从 README 或 agentic 网络搜索提炼，供进一步检索）。
 *  字段为用户定稿模板：一句话/详述 + 结构化元数据，便于全文/向量检索与筛选。 */
export interface GithubSummary {
  one_liner: string; // 一句话定位（≤30 字）
  description: string; // 详细介绍（2-4 句）
  category: string; // 主题中性功能类别：采集/接收|处理/解码|可视化/仪表盘|建模/仿真|框架/库|驱动/固件|其他
  supported_protocols: string[]; // 涉及的协议
  has_network_service: boolean; // 是否有网口/服务端
  default_ports: string[]; // 默认/常见端口
  deployment: string[]; // docker|源码|二进制…
  tech_stack: string[]; // 语言/技术栈
  hardware: string[]; // 依赖硬件（如各类采集/接收设备），无则空数组
  license: string | null; // 许可证
  homepage: string | null; // 主页
  vendor_or_org: string | null; // 作者/组织
  search_keywords: string[]; // 便于检索的关键词
  confidence: number; // 0..1
}

/** GitHub 仓库元数据（从 API 取，比 LLM 猜更准）。 */
export interface RepoMeta {
  stars: number | null;
  lastActive: string | null; // YYYY-MM
  license: string | null;
  homepage: string | null;
  language: string | null;
  repoUrl: string | null;
}

const GH_API = 'https://api.github.com';

/** 串行化的最小间隔限速门（避免触发 GitHub 二级限速）。 */
class RateGate {
  private last = 0;
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly minIntervalMs: number) {}
  wait(): Promise<void> {
    const p = this.chain.then(async () => {
      const delay = this.last + this.minIntervalMs - Date.now();
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      this.last = Date.now();
    });
    this.chain = p.catch(() => undefined);
    return p;
  }
}

/**
 * 按是否带 GITHUB_TOKEN 选限速间隔（毫秒）。GitHub 硬限：
 *   search  认证 30/min→2s，未认证 10/min→6s；
 *   core(README/元数据) 认证 5000/时≈720ms，未认证 60/时→60s。
 * 无 token 时必须显著放慢，否则很快触发 403 二级限速。请求保持串行（官方建议避免并发以免二级限速）。
 */
export function ghRateIntervals(hasToken: boolean): { search: number; core: number } {
  return hasToken ? { search: 2000, core: 720 } : { search: 6000, core: 60000 };
}

const HAS_GH_TOKEN = !!process.env.GITHUB_TOKEN?.trim();
const { search: SEARCH_INTERVAL_MS, core: CORE_INTERVAL_MS } = ghRateIntervals(HAS_GH_TOKEN);
const searchGate = new RateGate(SEARCH_INTERVAL_MS);
const readmeGate = new RateGate(CORE_INTERVAL_MS);

/** 简单并发池：最多 concurrency 个 worker 并行消费 items。 */
export async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const n = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: n }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      await worker(items[cur]);
    }
  });
  await Promise.all(workers);
}

function ghHeaders(): Record<string, string> {
  const h: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'data-search-enrich',
    'x-github-api-version': '2022-11-28',
  };
  const tok = process.env.GITHUB_TOKEN?.trim();
  if (tok) h.authorization = `Bearer ${tok}`;
  return h;
}

async function ghFetch(url: string, accept?: string): Promise<Response> {
  const headers = ghHeaders();
  if (accept) headers.accept = accept;
  return fetch(url, { headers, signal: AbortSignal.timeout(15000) });
}

/** 从 github.com URL 解析 owner/repo。 */
export function parseGithubRepo(url: string | null | undefined): { owner: string; repo: string } | null {
  if (!url) return null;
  const m = url.match(/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/i, '') };
}

/** 规范化用于名字比对：去掉非字母数字，转小写。 */
function normName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** 判断搜索命中的仓库名是否真对应该软件名，防止把泛名绑到不相关的高星仓库。 */
export function repoMatchesName(name: string, fullName: string): boolean {
  const n = normName(name);
  if (!n) return false;
  const repo = normName(fullName.split('/')[1] ?? '');
  if (!repo) return false;
  // 名字太短(泛名，如 qle/fm/rx)：要求仓库名段精确等于，避免误绑。
  if (n.length < 4) return repo === n;
  // 子串匹配时，被包含的一方至少 4 字符，避免短片段误命中。
  if (repo.includes(n)) return true;
  if (n.includes(repo) && repo.length >= 4) return true;
  return false;
}

/** 用 GitHub 搜索 API 按软件名找最相关仓库（无 repo_url 时的兜底）。
 *  取前若干候选并做名字校验，只有名字确实对应才采用，否则返回 null（退回联网搜索/页面正文）。 */
export async function searchRepo(name: string): Promise<{ owner: string; repo: string; url: string } | null> {
  // 通用：只按软件名检索，不注入任何领域主题词（SDR/水声等主题切换都不受影响）。
  const q = encodeURIComponent(`${name} in:name,description`);
  await searchGate.wait();
  const res = await ghFetch(`${GH_API}/search/repositories?q=${q}&sort=stars&per_page=5`);
  if (!res.ok) return null;
  const data = (await res.json()) as { items?: Array<{ full_name?: string; html_url?: string }> };
  for (const it of data.items ?? []) {
    if (!it.full_name || !it.html_url) continue;
    if (!repoMatchesName(name, it.full_name)) continue;
    const [owner, repo] = it.full_name.split('/');
    return { owner, repo, url: it.html_url };
  }
  return null;
}

/** 拉取仓库 README 原文（raw）。 */
export async function fetchReadme(owner: string, repo: string): Promise<string | null> {
  await readmeGate.wait();
  const res = await ghFetch(`${GH_API}/repos/${owner}/${repo}/readme`, 'application/vnd.github.raw');
  if (!res.ok) return null;
  const text = await res.text();
  return text.trim() || null;
}

/** 拉取仓库元数据（stars / 最近活跃 / license / 主页 / 语言）。 */
export async function fetchRepoMeta(owner: string, repo: string): Promise<RepoMeta | null> {
  await readmeGate.wait();
  const res = await ghFetch(`${GH_API}/repos/${owner}/${repo}`);
  if (!res.ok) return null;
  const d = (await res.json()) as {
    stargazers_count?: number;
    pushed_at?: string;
    license?: { spdx_id?: string; name?: string } | null;
    homepage?: string | null;
    language?: string | null;
    html_url?: string;
  };
  return {
    stars: typeof d.stargazers_count === 'number' ? d.stargazers_count : null,
    lastActive: d.pushed_at ? d.pushed_at.slice(0, 7) : null,
    license: d.license?.spdx_id && d.license.spdx_id !== 'NOASSERTION' ? d.license.spdx_id : d.license?.name ?? null,
    homepage: d.homepage?.trim() || null,
    language: d.language ?? null,
    repoUrl: d.html_url ?? null,
  };
}

/** 定稿字段的统一 JSON 模板（README 与网络搜索共用）。 */
const SCHEMA_BLOCK = `输出 JSON（不要解释、不要 markdown 代码块），字段：
{
  "one_liner": "一句话定位（≤30字，如：基于 Web 的信号接收服务端）",
  "description": "详细介绍（2-4 句：做什么、怎么用、典型场景）",
  "category": "采集/接收|处理/解码|可视化/仪表盘|建模/仿真|框架/库|驱动/固件|其他 中选最贴切的一个",
  "supported_protocols": ["涉及的协议/数据格式，没有则空数组"],
  "has_network_service": true/false,   // 是否有可通过网络访问的服务端口(web UI/HTTP/WebSocket/TCP)，纯命令行/库为 false
  "default_ports": ["默认/常见监听端口，如 8073，没有则空数组"],
  "deployment": ["部署方式：docker/源码/二进制 等，未知则空数组"],
  "tech_stack": ["语言/技术栈，如 Python/C++"],
  "hardware": ["依赖硬件/设备，无则空数组"],
  "license": "许可证或 null",
  "homepage": "主页 URL 或 null",
  "vendor_or_org": "作者/组织或 null",
  "search_keywords": ["便于全文/向量检索的关键词，中英文皆可"],
  "confidence": 0.0   // 你对本摘要准确度的信心 0..1
}`;

// 通用（主题无关）：只按实体自身的功能类别客观描述它是什么，不预设 SDR/水声等任何领域主题。
const README_SYSTEM =
  `你分析一个开源项目的 README，客观提炼结构化摘要：如实描述该项目本身是什么、做什么，按其功能归类（见 category），不预设任何领域主题。\n${SCHEMA_BLOCK}`;
const PAGES_SYSTEM =
  `你根据一个软件在若干网页中出现的正文，客观提炼结构化摘要：如实描述该软件本身是什么、做什么，按其功能归类；信息不足的字段用 null 或空数组，不要编造。\n${SCHEMA_BLOCK}`;
const WEB_SYSTEM =
  `你可以联网搜索。请检索这个软件的官方主页、代码仓库、文档与介绍，据此客观提炼结构化摘要：如实描述该软件本身是什么、做什么，按其功能归类；实在查不到的字段用 null 或空数组，不要编造。\n${SCHEMA_BLOCK}`;

const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

// 定稿的 7 类主题中性功能类别；模型可能回英文/近义词，统一归一化到这套词表。
const CATEGORY_CANON = new Set(['采集/接收', '处理/解码', '可视化/仪表盘', '建模/仿真', '框架/库', '驱动/固件', '其他']);
const CATEGORY_ALIASES: Record<string, string> = {
  // 采集/接收
  '采集': '采集/接收', '接收': '采集/接收', '接收机': '采集/接收', '采集/接收': '采集/接收',
  capture: '采集/接收', acquisition: '采集/接收', receiver: '采集/接收', rx: '采集/接收', sensor: '采集/接收',
  sdr_rx: '采集/接收', recorder: '采集/接收',
  // 处理/解码
  '处理': '处理/解码', '解码': '处理/解码', '解码器': '处理/解码', '解调': '处理/解码', '处理/解码': '处理/解码',
  decoder: '处理/解码', decode: '处理/解码', decoding: '处理/解码', processing: '处理/解码', dsp: '处理/解码',
  demod: '处理/解码', demodulator: '处理/解码', analysis: '处理/解码',
  // 可视化/仪表盘
  '可视化': '可视化/仪表盘', '仪表盘': '可视化/仪表盘', '面板': '可视化/仪表盘', '可视化/仪表盘': '可视化/仪表盘',
  dashboard: '可视化/仪表盘', visualization: '可视化/仪表盘', panel: '可视化/仪表盘', ui: '可视化/仪表盘',
  gui: '可视化/仪表盘', plot: '可视化/仪表盘', viewer: '可视化/仪表盘',
  // 建模/仿真
  '建模': '建模/仿真', '仿真': '建模/仿真', '模拟': '建模/仿真', '建模/仿真': '建模/仿真',
  modeling: '建模/仿真', simulation: '建模/仿真', simulator: '建模/仿真', model: '建模/仿真',
  // 框架/库
  '框架': '框架/库', '库': '框架/库', '框架/库': '框架/库',
  framework: '框架/库', lib: '框架/库', library: '框架/库', sdk: '框架/库', toolkit: '框架/库', platform: '框架/库',
  // 驱动/固件
  '驱动': '驱动/固件', '固件': '驱动/固件', '驱动/固件': '驱动/固件',
  driver: '驱动/固件', firmware: '驱动/固件',
  // 其他
  other: '其他', misc: '其他', unknown: '其他',
};

/** 把模型返回的类别归一化到定稿 7 类；已是定稿类别直接保留，知名近义词映射，未知一律回落 其他。 */
export function normalizeCategory(raw: string): string {
  const v = raw.trim();
  if (!v) return '其他';
  if (CATEGORY_CANON.has(v)) return v;
  const low = v.toLowerCase();
  return CATEGORY_ALIASES[v] ?? CATEGORY_ALIASES[low] ?? '其他';
}

/** 从可能夹带说明文字/代码块的文本中截取最外层 JSON 对象。 */
function extractJsonObject(text: string): string {
  const s = stripFences(text).trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  return start >= 0 && end > start ? s.slice(start, end + 1) : s;
}

/** 解析 flash 输出为定稿 GithubSummary。 */
function parseSummary(text: string): GithubSummary | null {
  if (!text.trim()) return null;
  let o: Record<string, unknown>;
  try {
    o = parseJsonLoose(extractJsonObject(text)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const one = str(o.one_liner) || str(o.purpose);
  const desc = str(o.description) || str(o.summary);
  if (!one && !desc) return null;
  return {
    one_liner: one,
    description: desc,
    category: normalizeCategory(str(o.category)),
    supported_protocols: strArr(o.supported_protocols).length ? strArr(o.supported_protocols) : strArr(o.protocols),
    has_network_service: o.has_network_service === true || o.has_network_port === true,
    default_ports: strArr(o.default_ports),
    deployment: strArr(o.deployment),
    tech_stack: strArr(o.tech_stack),
    hardware: strArr(o.hardware),
    license: strOrNull(o.license),
    homepage: strOrNull(o.homepage),
    vendor_or_org: strOrNull(o.vendor_or_org),
    search_keywords: strArr(o.search_keywords),
    confidence: typeof o.confidence === 'number' ? Math.max(0, Math.min(1, o.confidence)) : 0.5,
  };
}

/** flash 从 README 提炼定稿摘要。 */
export async function summarizeReadme(name: string, readme: string): Promise<GithubSummary | null> {
  const res = await completeDeepseek(
    MODEL_FLASH,
    README_SYSTEM,
    [{ role: 'user', content: `项目名：${name}\n\nREADME：\n${readme.slice(0, 12000)}` }],
    2048,
  );
  return parseSummary(res.text);
}

export function ensureGithubTable(db: DB): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS github_repos (
       entity_id        TEXT PRIMARY KEY,
       canonical        TEXT,
       repo_url         TEXT,
       owner            TEXT,
       repo             TEXT,
       purpose          TEXT,
       protocols_json   TEXT,
       has_network_port INTEGER,
       default_ports_json TEXT,
       language         TEXT,
       summary_text     TEXT,
       status           TEXT,          -- ok | no_repo | no_readme | error
       error            TEXT,
       fetched_at       TEXT
     )`,
  );
  // 迁移：来源列 + 定稿摘要模板的结构化列（幂等补列）。
  const cols = db.prepare(`PRAGMA table_info(github_repos)`).all() as Array<{ name: string }>;
  const have = new Set(cols.map((c) => c.name));
  const wanted: Array<[string, string]> = [
    ['source', 'TEXT'], // github_readme | agentic_search | pages
    ['category', 'TEXT'],
    ['deployment_json', 'TEXT'],
    ['tech_stack_json', 'TEXT'],
    ['hardware_json', 'TEXT'],
    ['license', 'TEXT'],
    ['homepage', 'TEXT'],
    ['vendor', 'TEXT'],
    ['stars', 'INTEGER'],
    ['last_active', 'TEXT'],
    ['keywords_json', 'TEXT'],
    ['confidence', 'REAL'],
  ];
  for (const [name, type] of wanted) {
    if (!have.has(name)) db.exec(`ALTER TABLE github_repos ADD COLUMN ${name} ${type}`);
  }
}

/** 汇总某实体在已抓页面里的正文（用于无 GitHub 仓库时的兜底摘要）。 */
export function gatherEntityPageText(db: DB, entityId: string, canonical: string, maxChars = 10000): string {
  let rows = db
    .prepare(
      `SELECT p.title AS title, p.text AS text
       FROM page_entities pe JOIN pages p ON p.url_hash = pe.url_hash
       WHERE pe.entity_id = ? AND p.status='ok' AND p.text_len > 200
       ORDER BY pe.confidence DESC, p.text_len DESC
       LIMIT 5`,
    )
    .all(entityId) as Array<{ title: string | null; text: string | null }>;
  // 存量资产派生实体可能没有 page_entities 行：回落经其实例端点（instance_id 即页 url_hash）取已抓正文。
  if (!rows.length) {
    rows = db
      .prepare(
        `SELECT p.title AS title, p.text AS text
         FROM asset_instances ai JOIN pages p ON p.url_hash = ai.instance_id
         WHERE ai.entity_id = ? AND p.status='ok' AND p.text_len > 200
         ORDER BY p.text_len DESC
         LIMIT 5`,
      )
      .all(entityId) as Array<{ title: string | null; text: string | null }>;
  }
  const parts: string[] = [];
  let total = 0;
  for (const r of rows) {
    const seg = `【${r.title ?? canonical}】\n${(r.text ?? '').trim().slice(0, 4000)}`;
    if (total + seg.length > maxChars) break;
    parts.push(seg);
    total += seg.length;
  }
  return parts.join('\n\n---\n\n');
}

/** flash 从已抓页面正文提炼定稿摘要（有本地页面正文时的兜底）。 */
export async function summarizeFromPages(name: string, pageText: string): Promise<GithubSummary | null> {
  const res = await completeDeepseek(
    MODEL_FLASH,
    PAGES_SYSTEM,
    [{ role: 'user', content: `软件名：${name}\n\n相关网页正文：\n${pageText.slice(0, 12000)}` }],
    2048,
  );
  return parseSummary(res.text);
}

/** 无 GitHub 仓库时：flash 自带联网搜索（服务端 web_search）→ 定稿摘要。 */
export async function summarizeViaWebSearch(name: string): Promise<GithubSummary | null> {
  // 联网检索会消耗输出预算（多轮 server_tool_use），给足 token 以留出最终 JSON 空间。
  const res = await completeDeepseekWebSearch(
    MODEL_FLASH,
    WEB_SYSTEM,
    [{ role: 'user', content: `软件名：${name}\n请联网搜索该软件，然后按上面的 JSON 模板输出摘要。` }],
    8192,
  );
  return parseSummary(res.text);
}

export interface EnrichRow {
  entity_id: string;
  canonical: string;
  repo_url: string | null;
}

/** 待富集的软件实体：从未生成过摘要的优先（按创建序），其次旧失败行；隐藏实体不消耗预算。 */
export function selectSoftwareToEnrich(
  db: DB,
  limit: number,
  onlyMissing: boolean,
  retryErrorsBefore = new Date().toISOString(),
): EnrichRow[] {
  ensureGithubTable(db);
  // 完成行永久排除；失败/旧格式行只在早于本轮边界时重试，避免 watch 同轮热循环。
  const missing = onlyMissing
    ? `AND NOT EXISTS (
         SELECT 1 FROM github_repos r WHERE r.entity_id=e.entity_id
           AND ((r.status='ok' AND r.category IS NOT NULL)
             OR COALESCE(r.fetched_at,'') >= @retry_before))`
    : '';
  const lim = limit > 0 ? 'LIMIT @limit' : '';
  const stmt = db.prepare(
    `SELECT e.entity_id, e.canonical, e.repo_url AS repo_url
       FROM entities e
       WHERE e.kind='software' ${missing}${hiddenEntityClause(db, 'e.entity_id')}
       ORDER BY EXISTS(SELECT 1 FROM github_repos g WHERE g.entity_id=e.entity_id) ASC, e.rowid ASC
       ${lim}`,
  );
  return stmt.all({ retry_before: retryErrorsBefore, limit }) as EnrichRow[];
}

export interface EnrichStats {
  processed: number;
  ok: number;
  noRepo: number;
  noReadme: number;
  errors: number;
}

/** 逐个软件实体：定位 github 仓库 → 拉 README → flash 摘要 → 落 github_repos。 */
export async function runGithubEnrich(
  db: DB,
  opts: {
    limit: number;
    onlyMissing?: boolean;
    allowSearch?: boolean;
    concurrency?: number;
    /** 返回 true 时在批间优雅停止（预算用尽等）。 */
    shouldStop?: () => boolean;
    /** 早于此时刻的失败行可重试；同一 watch 运行内固定。 */
    retryErrorsBefore?: string;
    onProgress?: (s: EnrichStats) => void;
  },
): Promise<EnrichStats> {
  ensureGithubTable(db);
  const rows = selectSoftwareToEnrich(
    db,
    opts.limit,
    opts.onlyMissing ?? true,
    opts.retryErrorsBefore,
  );
  const stats: EnrichStats = { processed: 0, ok: 0, noRepo: 0, noReadme: 0, errors: 0 };
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const upsert = db.prepare(
    `INSERT INTO github_repos
       (entity_id,canonical,repo_url,owner,repo,purpose,protocols_json,has_network_port,default_ports_json,language,summary_text,status,error,fetched_at,source,
        category,deployment_json,tech_stack_json,hardware_json,license,homepage,vendor,stars,last_active,keywords_json,confidence)
     VALUES (@entity_id,@canonical,@repo_url,@owner,@repo,@purpose,@protocols_json,@has_network_port,@default_ports_json,@language,@summary_text,@status,@error,@fetched_at,@source,
        @category,@deployment_json,@tech_stack_json,@hardware_json,@license,@homepage,@vendor,@stars,@last_active,@keywords_json,@confidence)
     ON CONFLICT(entity_id) DO UPDATE SET
       canonical=excluded.canonical, repo_url=excluded.repo_url, owner=excluded.owner, repo=excluded.repo,
       purpose=excluded.purpose, protocols_json=excluded.protocols_json, has_network_port=excluded.has_network_port,
       default_ports_json=excluded.default_ports_json, language=excluded.language, summary_text=excluded.summary_text,
       status=excluded.status, error=excluded.error, fetched_at=excluded.fetched_at, source=excluded.source,
       category=excluded.category, deployment_json=excluded.deployment_json, tech_stack_json=excluded.tech_stack_json,
       hardware_json=excluded.hardware_json, license=excluded.license, homepage=excluded.homepage, vendor=excluded.vendor,
       stars=excluded.stars, last_active=excluded.last_active, keywords_json=excluded.keywords_json, confidence=excluded.confidence`,
  );

  const processRow = async (row: EnrichRow): Promise<void> => {
    const now = new Date().toISOString();
    const base = {
      entity_id: row.entity_id,
      canonical: row.canonical,
      repo_url: row.repo_url,
      owner: null as string | null,
      repo: null as string | null,
      purpose: null as string | null, // one_liner
      protocols_json: null as string | null,
      has_network_port: null as number | null,
      default_ports_json: null as string | null,
      language: null as string | null,
      summary_text: null as string | null, // description
      status: 'error',
      error: null as string | null,
      fetched_at: now,
      source: null as string | null,
      category: null as string | null,
      deployment_json: null as string | null,
      tech_stack_json: null as string | null,
      hardware_json: null as string | null,
      license: null as string | null,
      homepage: null as string | null,
      vendor: null as string | null,
      stars: null as number | null,
      last_active: null as string | null,
      keywords_json: null as string | null,
      confidence: null as number | null,
    };
    const applySummary = (sum: GithubSummary, source: string): void => {
      base.purpose = sum.one_liner;
      base.summary_text = sum.description;
      base.protocols_json = JSON.stringify(sum.supported_protocols);
      base.has_network_port = sum.has_network_service ? 1 : 0;
      base.default_ports_json = JSON.stringify(sum.default_ports);
      // 落库前再兜一次归一化：即使调用方直接构造 GithubSummary（绕过 parseSummary），也保证是七类之一。
      base.category = normalizeCategory(sum.category);
      base.deployment_json = JSON.stringify(sum.deployment);
      base.tech_stack_json = JSON.stringify(sum.tech_stack);
      base.hardware_json = JSON.stringify(sum.hardware);
      // 语言优先取仓库元数据（下方 meta 合并），此处先用技术栈首项兜底。
      base.language = base.language ?? sum.tech_stack[0] ?? null;
      base.license = base.license ?? sum.license;
      base.homepage = base.homepage ?? sum.homepage;
      base.vendor = sum.vendor_or_org;
      base.keywords_json = JSON.stringify(sum.search_keywords);
      base.confidence = sum.confidence;
      base.status = 'ok';
      base.source = source;
    };
    const applyMeta = (meta: RepoMeta): void => {
      base.stars = meta.stars;
      base.last_active = meta.lastActive;
      if (meta.language) base.language = meta.language;
      if (meta.license) base.license = meta.license;
      if (meta.homepage) base.homepage = meta.homepage;
    };
    // 有本地页面正文时的兜底（agentic 搜索也无结果时最后一招）。
    const tryPagesFallback = async (): Promise<boolean> => {
      const text = gatherEntityPageText(db, row.entity_id, row.canonical);
      if (!text) return false;
      const sum = await summarizeFromPages(row.canonical, text);
      if (!sum) return false;
      applySummary(sum, 'pages');
      return true;
    };
    try {
      let loc = parseGithubRepo(row.repo_url);
      if (!loc && (opts.allowSearch ?? true)) {
        try {
          const found = await searchRepo(row.canonical);
          if (found) {
            loc = { owner: found.owner, repo: found.repo };
            base.repo_url = found.url;
          }
        } catch {
          /* 网络异常视同未找到，落入下方兜底，避免整行 error */
        }
      }
      let readme: string | null = null;
      if (loc) {
        base.owner = loc.owner;
        base.repo = loc.repo;
        // 先取仓库元数据（stars/license/主页/语言/最近活跃），再拉 README；网络异常落入兜底。
        try {
          const meta = await fetchRepoMeta(loc.owner, loc.repo);
          if (meta) applyMeta(meta);
          readme = await fetchReadme(loc.owner, loc.repo);
        } catch {
          readme = null;
        }
      }
      // 找到 GitHub → 读 README 让 AI 摘要（summary_source=github_readme）。
      if (loc && readme) {
        const sum = await summarizeReadme(row.canonical, readme);
        if (sum) {
          applySummary(sum, 'github_readme');
          stats.ok++;
          upsert.run(base);
          return;
        }
      }
      // 本地已抓页面正文优先（有抓取证据、更省、避免被伪装站误导）。
      if (await tryPagesFallback()) {
        stats.ok++;
        upsert.run(base);
        return;
      }
      // 找不到 GitHub 且无页面正文 → agentic 网络搜索让 AI 摘要（summary_source=agentic_search）。
      if (!loc) {
        const web = await summarizeViaWebSearch(row.canonical);
        if (web) {
          applySummary(web, 'agentic_search');
          stats.ok++;
          upsert.run(base);
          return;
        }
      }
      if (!loc) { base.status = 'no_repo'; stats.noRepo++; }
      else if (!readme) { base.status = 'no_readme'; stats.noReadme++; }
      else { base.status = 'error'; base.error = 'summary_empty'; stats.errors++; }
      upsert.run(base);
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e;
      base.status = 'error';
      base.error = (e as Error).message.slice(0, 200);
      stats.errors++;
      try {
        upsert.run(base);
      } catch {
        /* ignore */
      }
    }
  };

  let stopped = false;
  await runPool(rows, concurrency, async (row) => {
    if (stopped) return;
    if (opts.shouldStop?.()) {
      stopped = true;
      return;
    }
    try {
      await processRow(row);
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        stopped = true;
        return;
      }
      throw error;
    }
    stats.processed++;
    opts.onProgress?.(stats);
  });
  return stats;
}

/** github 摘要概况（看板/页面展示）。 */
export function githubStats(db: DB): { total: number; ok: number; withPort: number; noRepo: number } {
  ensureGithubTable(db);
  const total = (db.prepare('SELECT COUNT(*) c FROM github_repos').get() as { c: number }).c;
  const ok = (db.prepare("SELECT COUNT(*) c FROM github_repos WHERE status='ok'").get() as { c: number }).c;
  const withPort = (db.prepare('SELECT COUNT(*) c FROM github_repos WHERE has_network_port=1').get() as { c: number }).c;
  const noRepo = (db.prepare("SELECT COUNT(*) c FROM github_repos WHERE status='no_repo'").get() as { c: number }).c;
  return { total, ok, withPort, noRepo };
}

export interface GithubRow {
  canonical: string;
  repoUrl: string | null;
  language: string | null;
  hasNetworkPort: number | null;
  protocols: string | null;
  defaultPorts: string | null;
  purpose: string | null; // one_liner
  summary: string | null; // description
  status: string | null;
  source: string | null;
  fetchedAt: string | null;
  category: string | null;
  deployment: string | null;
  techStack: string | null;
  hardware: string | null;
  license: string | null;
  homepage: string | null;
  vendor: string | null;
  stars: number | null;
  lastActive: string | null;
  keywords: string | null;
  confidence: number | null;
}

const GITHUB_ROW_SELECT_BASE = `SELECT canonical, repo_url AS repoUrl, language, has_network_port AS hasNetworkPort,
            protocols_json AS protocols, default_ports_json AS defaultPorts,
            purpose, summary_text AS summary, status, source, fetched_at AS fetchedAt,
            category, deployment_json AS deployment, tech_stack_json AS techStack, hardware_json AS hardware,
            license, homepage, vendor, stars, last_active AS lastActive, keywords_json AS keywords, confidence
     FROM github_repos`;

/** 行查询基座 + 隐藏实体过滤（审查判不相关的实体不对外暴露摘要）。 */
function githubRowSelect(db: DB): string {
  return `${GITHUB_ROW_SELECT_BASE} WHERE 1=1${hiddenCanonicalClause(db, 'github_repos.canonical')}`;
}

export function githubList(db: DB, limit: number): GithubRow[] {
  ensureGithubTable(db);
  const lim = limit > 0 ? ' LIMIT ?' : '';
  const stmt = db.prepare(`${githubRowSelect(db)} ORDER BY (status='ok') DESC, has_network_port DESC, fetched_at DESC${lim}`);
  return (lim ? stmt.all(limit) : stmt.all()) as GithubRow[];
}

/** 单条软件摘要（看板展开行按需加载）。 */
export function githubGet(db: DB, canonical: string): GithubRow | null {
  ensureGithubTable(db);
  const row = db.prepare(`${githubRowSelect(db)} AND canonical=? ORDER BY (status='ok') DESC LIMIT 1`).get(canonical);
  return (row as GithubRow | undefined) ?? null;
}

/** 批量取多个 canonical 的 GitHub 摘要（每个 canonical 取最佳一行），返回 canonical → row 映射。 */
export function githubGetBatch(db: DB, canonicals: string[]): Map<string, GithubRow | null> {
  ensureGithubTable(db);
  const result = new Map<string, GithubRow | null>();
  for (const c of canonicals) result.set(c, null);
  if (!canonicals.length) return result;
  const placeholders = canonicals.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT * FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY canonical ORDER BY (status='ok') DESC) rn
       FROM (${githubRowSelect(db)}) WHERE canonical IN (${placeholders})
     ) WHERE rn=1`,
  ).all(...canonicals) as GithubRow[];
  for (const r of rows) result.set(r.canonical, r);
  return result;
}
