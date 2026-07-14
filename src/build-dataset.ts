import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { ASSET_TYPES, DISCOVERY_TYPES, PAGE_ROLES, normalizeEntityName } from './taxonomy.js';

/* ============================================================
 * 微调数据集构建：pages(正文) + page_labels(新 5 维标签) → embedding 模型微调数据集。
 * 输入：整页正文（不再字符截断），按 bge-m3 真 token 预算 + 句界切成 chunks[]。
 * 输出：5 维分类标签。训练侧对 chunks 逐块编码后 mean-pool → 5 个分类头。
 * 目标模型 bge-m3（XLM-RoBERTa，8192 token 编码器）。
 * 用法：npm run dataset -- [--db path] [--out dir] [--budget N] [--val-ratio P] [--seed N] [--limit N]
 *
 * 管线全貌：expand(关键词) → search(抓取+渲染) → classify(打标签) → dataset(本模块)
 * ============================================================ */

type DB = InstanceType<typeof Database>;

/**
 * 每块打包预算。按「unit token 之和 ≤ CHUNK_BUDGET」打包。
 * 用 8000 而非 8190：Σ(unit lens) 比「整块 encode」略大（BPE 跨边界合并会减少 token），
 * 留 ~190 token 余量吸收该差值 + 模型 <s></s> 两个特殊符，保证训练侧整块 encode ≤8192。
 * （实测 transformers.js 对长串 encode 是超线性的：30k 字符要 15s；故全程只在 unit 空间操作，
 *   永不 encode 长全文/长块。）
 */
export const CHUNK_BUDGET = 8000;
/** 模型上下文窗口（bge-m3 = 8192 token）。 */
export const MODEL_CONTEXT_TOKENS = 8192;
/** 无 tokenizer 降级时的字符预算（CJK/ASCII，保证不溢出 8192 token 的安全上界）。 */
export const FALLBACK_BUDGET_CJK = 6000;
export const FALLBACK_BUDGET_ASCII = 24000;

/** 单条微调样本。 */
export interface FTRow {
  id: string; // url_hash，便于回溯
  text: string; // 全文（title + '\n' + body），未截断，source of truth；chunks.join('') === text
  title: string;
  domain: string;
  provider: string;
  is_asset: boolean;
  asset_type: string | null;
  is_discovery: boolean;
  discovery_type: string | null;
  role: string | null;
  entity_name: string | null;
  is_disagreement?: boolean;
  token_len: number | null; // 全文 bge-m3 真 token 数；降级模式为 null
  char_len: number; // 全文字符数
  overflow: boolean; // n_chunks > 1：需要 pooling
  chunks: string[]; // 句界 + token 预算打包的文本块；短页为 [text]
  n_chunks: number;
}

/** 分块器：real（bge-m3 tokenizer）或 fallback（字符预算）。 */
export interface Chunker {
  mode: 'bge-m3' | 'char-fallback';
  /** 把全文切成 ≤ 预算的若干块；顺带返回全文 token 数（fallback 为 null），避免外层重复 encode。 */
  chunk(text: string): { chunks: string[]; hardSplit: boolean; tokenLen: number | null };
}

/** label2id schema 里单个维度的规格。 */
export interface DimSpec {
  type: 'single' | 'multi';
  nullable?: boolean; // single 专有：允许 null（如 role）
  classes: string[]; // 已排序；id = 下标
}

export interface ChunkMeta {
  mode: Chunker['mode'];
  budget: number;
  note: string;
}

export interface LabelSchema {
  input: Record<string, unknown>;
  labels: Record<string, DimSpec>;
}

/* ---------------- 纯函数（便于单测）---------------- */

/** 拼 title + body 为全文（不截断）。 */
export function composeText(title: string | null, body: string): string {
  return (title && title.trim() ? title.trim() + '\n' : '') + body;
}

/**
 * 把全文切成「单元」（保留所有分隔符，join 精确还原）。
 * 切点（零宽）：换行后；中文 。！？ 后；ASCII .!? 后且后接空白（避开小数点/版本号 3.14 / v1.2）。
 */
export function splitUnits(text: string): string[] {
  if (!text) return [];
  return text
    .split(/(?<=[\n。！？])|(?<=[.!?])(?=\s)/)
    .filter((u) => u.length > 0);
}

/** 判断字符是否 CJK（用于 fallback 的字符预算选择）。 */
export function isCjk(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (
    (c >= 0x4e00 && c <= 0x9fff) || // CJK 统一
    (c >= 0x3400 && c <= 0x4dbf) || // 扩展A
    (c >= 0x3000 && c <= 0x303f) || // CJK 标点
    (c >= 0xff00 && c <= 0xffef) // 全角
  );
}

/**
 * 贪心打包：累加 unit，加进去超 budget 就封块开新块。
 * - lengths[i] 与 units[i] 对齐，是该 unit 的 token/字符计量（由调用方一次性批量算好）。
 * - splitOver(unit) → 单个 unit 自身超预算时的硬切（返回若干块）。
 * 返回 chunks 与是否有 unit 被硬切。
 */
export function packChunks(
  units: readonly string[],
  lengths: number[],
  budget: number,
  splitOver: (s: string) => string[],
): { chunks: string[]; hardSplit: boolean } {
  const chunks: string[] = [];
  let cur = '';
  let curN = 0;
  let hardSplit = false;
  const flush = () => {
    if (cur.length > 0) chunks.push(cur);
    cur = '';
    curN = 0;
  };
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    const n = lengths[i] ?? 0;
    if (n > budget) {
      // 单个 unit 自身超预算 → 先封当前块，再硬切该 unit
      flush();
      const pieces = splitOver(u);
      // 硬切出的最后一块留作 cur 继续累加，其余独立成块
      for (let p = 0; p < pieces.length - 1; p++) chunks.push(pieces[p]);
      const last = pieces[pieces.length - 1] ?? '';
      cur = last;
      curN = last.length;
      hardSplit = true;
    } else if (curN === 0) {
      cur = u;
      curN = n;
    } else if (curN + n > budget) {
      flush();
      cur = u;
      curN = n;
    } else {
      cur += u;
      curN += n;
    }
  }
  flush();
  return { chunks, hardSplit };
}

/** 字符预算（fallback 用）：CJK 占比高用 CJK 预算，否则 ASCII 预算。 */
export function charBudgetFor(text: string): number {
  let cjk = 0;
  let total = 0;
  for (const ch of text) {
    total++;
    if (isCjk(ch)) cjk++;
  }
  return cjk / Math.max(1, total) > 0.3 ? FALLBACK_BUDGET_CJK : FALLBACK_BUDGET_ASCII;
}

/** fallback 分块器：按字符预算切，token_len 返回 null。 */
export function makeFallbackChunker(): Chunker {
  return {
    mode: 'char-fallback',
    chunk: (text: string) => {
      const budget = charBudgetFor(text);
      const splitOver = (s: string): string[] => {
        const out: string[] = [];
        for (let i = 0; i < s.length; i += budget) out.push(s.slice(i, i + budget));
        return out;
      };
      const units = splitUnits(text);
      const lengths = units.map((u) => u.length);
      const { chunks, hardSplit } = packChunks(units, lengths, budget, splitOver);
      return { chunks, hardSplit, tokenLen: null };
    },
  };
}

/**
 * real 分块器：bge-m3 tokenizer。国内走 hf-mirror（huggingface.co 直连不通）。
 * 加载失败返回 null（调用方降级到 fallback）。仅加载 tokenizer（不拉 ONNX 模型）。
 *
 * 性能关键（实测 transformers.js 对长串 encode 超线性，30k 字符要 15s；而 batch 编 5000 个短 unit 仅 170ms）：
 * 全程只在 unit 空间操作——splitUnits(瞬时) → batch 编码各 unit 取长度 → 按长度贪心打包。
 * 永不 encode 长全文/长块。token_len = Σ(unit lens)，是整块 encode 的轻微过估（BPE 跨边界合并），
 * 故按 ≤ CHUNK_BUDGET 打包即可保证训练侧整块 encode ≤8192，无需慢速 verify。
 */
export async function makeBgeChunker(): Promise<Chunker | null> {
  let tok: any;
  try {
    const mod: any = await import('@huggingface/transformers');
    mod.env.remoteHost = 'https://hf-mirror.com'; // 国内镜像；直连 huggingface.co 会 SSL 失败
    const AutoTokenizer = mod.AutoTokenizer ?? mod.default?.AutoTokenizer;
    tok = await AutoTokenizer.from_pretrained('Xenova/bge-m3');
  } catch (e) {
    console.warn(pc.yellow(`[dataset] bge-m3 tokenizer 加载失败，降级为字符预算分块：${(e as Error)?.message ?? e}`));
    return null;
  }

  /** batch 编码 units，返回每个 unit 的真实 token 数（attention_mask 行和）。 */
  const batchLens = (units: string[]): number[] => {
    if (!units.length) return [];
    try {
      const r: any = tok(units, { padding: true, truncation: true });
      const am: any = r.attention_mask;
      const list: any = am.tolist ? am.tolist() : am;
      // 2D 数组：每行求和（元素可能是 BigInt → Number()）
      if (Array.isArray(list) && Array.isArray(list[0])) {
        return list.map((row: any[]) => Array.from(row).reduce((a, x) => a + Number(x), 0));
      }
      // 一维 + shape：按列宽切行
      const cols: number = am.shape?.[1] ?? am.dims?.[1] ?? units.length;
      const flat: any[] = Array.from(list as ArrayLike<any>);
      const lens: number[] = [];
      for (let i = 0; i < units.length; i++) {
        let s = 0;
        for (let j = 0; j < cols; j++) s += Number(flat[i * cols + j]);
        lens.push(s);
      }
      return lens;
    } catch {
      // batch 失败 → 退化为逐个 encode（unit 通常很短，仍快）
      return units.map((u) => {
        const r = tok.encode(u);
        return Array.isArray(r) ? (r as number[]).length : Number(r?.length ?? r?.size ?? 0);
      });
    }
  };

  // 超大 unit（无标点的超长句）按字符预算安全上界切，避免 encode 长串
  const splitOver = (s: string): string[] => {
    const cb = charBudgetFor(s);
    const out: string[] = [];
    for (let i = 0; i < s.length; i += cb) out.push(s.slice(i, i + cb));
    return out;
  };

  return {
    mode: 'bge-m3',
    chunk: (text: string) => {
      const units = splitUnits(text);
      if (units.length === 0) return { chunks: [text], hardSplit: false, tokenLen: 0 };
      const lens = batchLens(units);
      const tokenLen = lens.reduce((a, b) => a + b, 0);
      const { chunks, hardSplit } = packChunks(units, lens, CHUNK_BUDGET, splitOver);
      return { chunks, hardSplit, tokenLen };
    },
  };
}

/** 从样本派生新 5 维 schema。枚举固定，保证小样本/smoke 下 id 稳定。 */
export function buildSchema(rows: FTRow[], meta: ChunkMeta): LabelSchema {
  void rows;
  const single = (classes: readonly string[], nullable = false): DimSpec => ({ type: 'single', nullable, classes: [...classes].sort() });
  return {
    input: {
      field: 'chunks',
      encoding: `每行 chunks: string[]；每块按 unit token 之和 ≤ ${meta.budget} 打包（Σ 过估 + 余量保证训练侧整块 encode ≤ ${MODEL_CONTEXT_TOKENS}）。chunks.join("") === text（全文）。`,
      chunk_budget_tokens: meta.budget,
      model_context_tokens: MODEL_CONTEXT_TOKENS,
      tokenization: meta.mode,
      short_page: 'token_len ≤ budget → chunks=[全文]，单次前向（与单块模型等价）。',
      long_page: '多块 → 逐块 embedding 模型编码后 mean-pool 得文档向量 → 5 个分类头。',
      token_len_field: '全文 bge-m3 token 数；char-fallback 模式为 null。',
      note: meta.note,
    },
    labels: {
      is_asset: single(['false', 'true']),
      asset_type: single(ASSET_TYPES, true),
      is_discovery: single(['false', 'true']),
      discovery_type: single(DISCOVERY_TYPES, true),
      role: single(PAGE_ROLES, true),
    },
  };
}

/** mulberry32 —— 确定性 PRNG（可复现划分）。 */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates 种子洗牌。 */
export function seededShuffle<T>(arr: readonly T[], rng: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 按 keyFn 分层抽样：每组内种子洗牌后取 valRatio% 做验证集。
 * 小组保护：每组至少留 1 条给训练（避免某类唯一样本落入 val）。
 */
export function stratifiedSplit<T>(
  rows: readonly T[],
  keyFn: (r: T) => string,
  valRatioPct: number,
  seed: number,
): { train: T[]; val: T[] } {
  const rng = mulberry32(seed);
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const k = keyFn(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  const train: T[] = [];
  const val: T[] = [];
  for (const [, g] of groups) {
    const shuffled = seededShuffle(g, rng);
    const nVal = Math.min(Math.round(g.length * (valRatioPct / 100)), Math.max(0, g.length - 1));
    val.push(...shuffled.slice(0, nVal));
    train.push(...shuffled.slice(nVal));
  }
  return { train, val };
}

export function groupedStratifiedSplit<T>(
  rows: readonly T[],
  groupFn: (r: T) => string,
  keyFn: (r: T) => string,
  valRatioPct: number,
  seed: number,
): { train: T[]; val: T[] } {
  if (!rows.length || valRatioPct <= 0) return { train: [...rows], val: [] };
  const ratio = Math.min(1, valRatioPct / 100);
  const groups = new Map<string, T[]>();
  const totalByKey = new Map<string, number>();
  for (const row of rows) {
    const group = groupFn(row);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(row);
    const key = keyFn(row);
    totalByKey.set(key, (totalByKey.get(key) ?? 0) + 1);
  }
  if (groups.size <= 1) return { train: [...rows], val: [] };

  const entries = [...groups.entries()].map(([group, items]) => {
    const byKey = new Map<string, number>();
    for (const row of items) {
      const key = keyFn(row);
      byKey.set(key, (byKey.get(key) ?? 0) + 1);
    }
    return { group, items, byKey };
  });
  const score = (count: number, byKey: Map<string, number>): number => {
    const sizeError = Math.abs(count - rows.length * ratio) / rows.length;
    const labelError = [...totalByKey].reduce(
      (sum, [key, total]) => sum + Math.abs((byKey.get(key) ?? 0) - total * ratio) / total,
      0,
    ) / Math.max(1, totalByKey.size);
    return sizeError * 2 + labelError;
  };

  let best = new Set<string>();
  let bestScore = Number.POSITIVE_INFINITY;
  for (let trial = 0; trial < 128; trial++) {
    const selected = new Set<string>();
    const order = seededShuffle(entries, mulberry32(seed + trial));
    const selectedByKey = new Map<string, number>();
    let selectedCount = 0;
    for (const entry of order) {
      const before = score(selectedCount, selectedByKey);
      selectedCount += entry.items.length;
      for (const [key, count] of entry.byKey) {
        selectedByKey.set(key, (selectedByKey.get(key) ?? 0) + count);
      }
      if (score(selectedCount, selectedByKey) < before) {
        selected.add(entry.group);
      } else {
        selectedCount -= entry.items.length;
        for (const [key, count] of entry.byKey) {
          selectedByKey.set(key, (selectedByKey.get(key) ?? 0) - count);
        }
      }
    }
    if (selected.size === 0) {
      let candidate = entries[0];
      let candidateScore = Number.POSITIVE_INFINITY;
      for (const entry of entries) {
        const oneScore = score(entry.items.length, entry.byKey);
        if (oneScore < candidateScore) {
          candidate = entry;
          candidateScore = oneScore;
        }
      }
      selected.add(candidate.group);
      selectedCount = candidate.items.length;
      for (const [key, count] of candidate.byKey) selectedByKey.set(key, count);
    }
    if (selected.size === groups.size) {
      const removed = order[order.length - 1];
      selected.delete(removed.group);
      selectedCount -= removed.items.length;
      for (const [key, count] of removed.byKey) {
        selectedByKey.set(key, (selectedByKey.get(key) ?? 0) - count);
      }
    }
    const currentScore = score(selectedCount, selectedByKey);
    if (currentScore < bestScore) {
      best = selected;
      bestScore = currentScore;
    }
  }

  return {
    train: rows.filter((row) => !best.has(groupFn(row))),
    val: rows.filter((row) => best.has(groupFn(row))),
  };
}

/* ---------------- 主流程 ---------------- */

interface Args {
  db: string;
  out: string;
  budget: number;
  valRatio: number; // 百分比，如 10
  seed: number;
  limit: number; // 0 = 全部
  noTokenizer: boolean; // 强制字符降级
  provider: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    db: settings.DB_PATH,
    out: 'data/dataset',
    budget: CHUNK_BUDGET,
    valRatio: 10,
    seed: 42,
    limit: 0,
    noTokenizer: false,
    provider: 'consensus',
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--out') a.out = parseRequiredString(argv[++i], '--out');
    else if (t === '--budget') a.budget = parseNonNegInt(argv[++i], '--budget');
    else if (t === '--val-ratio') {
      a.valRatio = parseNonNegInt(argv[++i], '--val-ratio');
      if (a.valRatio > 100) throw new ArgError('--val-ratio 需在 0~100 之间');
    } else if (t === '--seed') a.seed = parseNonNegInt(argv[++i], '--seed');
    else if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--no-tokenizer') a.noTokenizer = true;
    else if (t === '--provider') a.provider = parseRequiredString(argv[++i], '--provider');
  }
  return a;
}

interface RawRow {
  url_hash: string;
  domain: string | null;
  title: string | null;
  text: string | null;
  provider: string;
  is_asset: number;
  asset_type: string | null;
  is_discovery: number;
  discovery_type: string | null;
  role: string | null;
  entity_name: string | null;
  is_disagreement?: number | null;
}

interface PairedRawRow {
  url_hash: string;
  url: string;
  domain: string | null;
  title: string | null;
  text: string | null;
  g_is_asset: number;
  g_asset_type: string | null;
  g_is_discovery: number;
  g_discovery_type: string | null;
  g_role: string | null;
  g_entity_name: string | null;
  d_is_asset: number;
  d_asset_type: string | null;
  d_is_discovery: number;
  d_discovery_type: string | null;
  d_role: string | null;
  d_entity_name: string | null;
}

interface DisagreementRow {
  id: string;
  url: string;
  domain: string;
  title: string;
  text: string;
  differing_fields: string[];
  glm: Record<string, boolean | string | null>;
  deepseek: Record<string, boolean | string | null>;
}

function buckets(values: number[], edges: Array<[string, number]>): Record<string, number> {
  const b: Record<string, number> = {};
  for (const [name] of edges) b[name] = 0;
  for (const v of values) {
    let placed = false;
    for (const [name, upper] of edges) {
      if (v < upper) {
        b[name]++;
        placed = true;
        break;
      }
    }
    if (!placed) b[edges[edges.length - 1][0]]++;
  }
  return b;
}

const CHAR_EDGES: Array<[string, number]> = [
  ['<500', 500], ['500-2k', 2000], ['2k-4k', 4000], ['4k-8k', 8000], ['8k-12k', 12000], ['>12k', Infinity],
];
const TOKEN_EDGES: Array<[string, number]> = [
  ['<500', 500], ['500-1k', 1000], ['1k-2k', 2000], ['2k-4k', 4000], ['4k-8k', 8000], ['>8k', Infinity],
];

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  console.log(pc.cyan('[dataset] 初始化分块器…'));
  const chunker: Chunker = args.noTokenizer ? makeFallbackChunker() : (await makeBgeChunker()) ?? makeFallbackChunker();
  const meta: ChunkMeta =
    chunker.mode === 'bge-m3'
      ? { mode: 'bge-m3', budget: args.budget, note: '句界 + bge-m3 token 预算打包；国内走 hf-mirror。' }
      : { mode: 'char-fallback', budget: FALLBACK_BUDGET_CJK, note: '无 tokenizer：按 CJK≤6000/ASCII≤24000 字符预算打包（安全上界，偏保守）。' };
  console.log(pc.dim(`  分块模式: ${chunker.mode}${chunker.mode === 'bge-m3' ? ` | 预算 ${args.budget} token/块` : ` | 预算 CJK ${FALLBACK_BUDGET_CJK}/ASCII ${FALLBACK_BUDGET_ASCII} 字符/块`}`));

  const db = new Database(args.db, { readonly: true }) as DB;
  db.function('normalize_entity_name', { deterministic: true }, normalizeEntityName);
  const limitSql = args.limit > 0 ? `LIMIT ${args.limit}` : '';
  const comparisonProvider = args.provider === 'deepseek-with-disagreement';
  const raw = args.provider === 'consensus'
    ? db.prepare(
      `SELECT p.url_hash, p.domain, p.title, p.text, 'consensus' AS provider,
              g.is_asset, g.asset_type, g.is_discovery, g.discovery_type, g.role,
              CASE WHEN normalize_entity_name(g.entity_name) = normalize_entity_name(d.entity_name)
                   THEN g.entity_name ELSE NULL END AS entity_name
       FROM pages p
       JOIN page_labels g ON g.url_hash=p.url_hash AND g.provider='glm-5.2'
       JOIN page_labels d ON d.url_hash=p.url_hash AND d.provider='deepseek-pro'
       WHERE g.is_asset=d.is_asset
         AND COALESCE(g.asset_type, '')=COALESCE(d.asset_type, '')
         AND g.is_discovery=d.is_discovery
         AND COALESCE(g.discovery_type, '')=COALESCE(d.discovery_type, '')
         AND COALESCE(g.role, '')=COALESCE(d.role, '')
         AND p.status='ok' AND p.text IS NOT NULL AND length(trim(p.text)) >= 80
       ORDER BY p.url_hash ${limitSql}`,
    ).all() as RawRow[]
    : comparisonProvider
      ? db.prepare(
        `SELECT p.url_hash, p.domain, p.title, p.text,
                'deepseek-with-disagreement' AS provider,
                d.is_asset, d.asset_type, d.is_discovery, d.discovery_type,
                d.role, d.entity_name,
                CASE
                  WHEN g.url_hash IS NOT NULL
                   AND g.is_asset=d.is_asset
                   AND COALESCE(g.asset_type, '')=COALESCE(d.asset_type, '')
                   AND g.is_discovery=d.is_discovery
                   AND COALESCE(g.discovery_type, '')=COALESCE(d.discovery_type, '')
                   AND COALESCE(g.role, '')=COALESCE(d.role, '')
                  THEN 0 ELSE 1
                END AS is_disagreement
         FROM pages p
         JOIN page_labels d ON d.url_hash=p.url_hash AND d.provider='deepseek-pro'
         LEFT JOIN page_labels g ON g.url_hash=p.url_hash AND g.provider='glm-5.2'
         WHERE p.status='ok' AND p.text IS NOT NULL AND length(trim(p.text)) >= 80
         ORDER BY p.url_hash ${limitSql}`,
      ).all() as RawRow[]
    : db.prepare(
      `SELECT p.url_hash, p.domain, p.title, p.text, l.provider,
              l.is_asset, l.asset_type, l.is_discovery, l.discovery_type, l.role, l.entity_name
       FROM page_labels l JOIN pages p ON p.url_hash = l.url_hash
       WHERE l.provider = ? AND p.status='ok' AND p.text IS NOT NULL AND length(trim(p.text)) >= 80
       ORDER BY p.url_hash ${limitSql}`,
    ).all(args.provider) as RawRow[];
  const disagreements: DisagreementRow[] = args.provider === 'consensus'
    ? (db.prepare(
      `SELECT p.url_hash, p.url, p.domain, p.title, p.text,
              g.is_asset g_is_asset, g.asset_type g_asset_type,
              g.is_discovery g_is_discovery, g.discovery_type g_discovery_type,
              g.role g_role, g.entity_name g_entity_name,
              d.is_asset d_is_asset, d.asset_type d_asset_type,
              d.is_discovery d_is_discovery, d.discovery_type d_discovery_type,
              d.role d_role, d.entity_name d_entity_name
       FROM pages p
       JOIN page_labels g ON g.url_hash=p.url_hash AND g.provider='glm-5.2'
       JOIN page_labels d ON d.url_hash=p.url_hash AND d.provider='deepseek-pro'
       WHERE p.status='ok' AND p.text IS NOT NULL AND length(trim(p.text)) >= 80
       ORDER BY p.url_hash`,
    ).all() as PairedRawRow[]).flatMap((row) => {
      const glm = {
        is_asset: Boolean(row.g_is_asset),
        asset_type: row.g_asset_type,
        is_discovery: Boolean(row.g_is_discovery),
        discovery_type: row.g_discovery_type,
        role: row.g_role,
        entity_name: row.g_entity_name,
      };
      const deepseek = {
        is_asset: Boolean(row.d_is_asset),
        asset_type: row.d_asset_type,
        is_discovery: Boolean(row.d_is_discovery),
        discovery_type: row.d_discovery_type,
        role: row.d_role,
        entity_name: row.d_entity_name,
      };
      const differingFields = [
        ...(glm.is_asset === deepseek.is_asset ? [] : ['is_asset']),
        ...(glm.asset_type === deepseek.asset_type ? [] : ['asset_type']),
        ...(glm.is_discovery === deepseek.is_discovery ? [] : ['is_discovery']),
        ...(glm.discovery_type === deepseek.discovery_type ? [] : ['discovery_type']),
        ...(glm.role === deepseek.role ? [] : ['role']),
        ...(normalizeEntityName(glm.entity_name) === normalizeEntityName(deepseek.entity_name) ? [] : ['entity_name']),
      ];
      return differingFields.length ? [{
        id: row.url_hash,
        url: row.url,
        domain: row.domain ?? '',
        title: row.title ?? '',
        text: row.text ?? '',
        differing_fields: differingFields,
        glm,
        deepseek,
      }] : [];
    })
    : [];
  db.close();

  const rows: FTRow[] = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const r = raw[idx];
    const text = composeText(r.title, r.text ?? '');
    let chunks: string[];
    let tokenLen: number | null;
    try {
      const res = chunker.chunk(text);
      chunks = res.chunks;
      tokenLen = res.tokenLen;
    } catch (e) {
      // 单页分块异常 → 退化为整页一块，不阻断整批
      console.warn(pc.yellow(`[dataset] 分块失败，整页作一块：${r.url_hash} — ${(e as Error)?.message ?? e}`));
      chunks = [text];
      tokenLen = null;
    }
    rows.push({
      id: r.url_hash,
      text,
      title: (r.title ?? '').trim(),
      domain: (r.domain ?? '').trim(),
      provider: r.provider,
      is_asset: Boolean(r.is_asset),
      asset_type: r.asset_type,
      is_discovery: Boolean(r.is_discovery),
      discovery_type: r.discovery_type,
      role: r.role && r.role.trim() ? r.role.trim() : null,
      entity_name: r.entity_name && r.entity_name.trim() ? r.entity_name.trim() : null,
      ...(typeof r.is_disagreement === 'number'
        ? { is_disagreement: Boolean(r.is_disagreement) }
        : {}),
      token_len: tokenLen,
      char_len: text.length,
      overflow: chunks.length > 1,
      chunks,
      n_chunks: chunks.length,
    });
    if ((idx + 1) % 500 === 0) console.log(pc.dim(`  …分块 ${idx + 1}/${raw.length}`));
  }

  if (!rows.length) {
    console.error(pc.red(`没有可用样本（pages 需有正文，page_labels 需已用 ${args.provider} 打标）。先跑 crawl-urls/search + classify。`));
    process.exit(1);
  }

  const schema = buildSchema(rows, meta);
  const labelKey = (r: FTRow) =>
    `${r.is_disagreement ?? 'untracked'}:${r.is_asset}:${r.asset_type ?? 'null'}:${r.is_discovery}:${r.discovery_type ?? 'null'}:${r.role ?? 'null'}`;
  const { train, val } = groupedStratifiedSplit(
    rows,
    (r) => r.domain || r.id,
    labelKey,
    args.valRatio,
    args.seed,
  );

  mkdirSync(args.out, { recursive: true });
  const writeJsonl = <T>(name: string, data: T[]) =>
    writeFileSync(join(args.out, name), data.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  writeJsonl('all.jsonl', rows);
  writeJsonl('train.jsonl', train);
  writeJsonl('val.jsonl', val);
  if (comparisonProvider) {
    writeJsonl('train_consensus.jsonl', train.filter((row) => row.is_disagreement === false));
    writeJsonl('train_disagreement.jsonl', train.filter((row) => row.is_disagreement === true));
    writeJsonl('val_consensus.jsonl', val.filter((row) => row.is_disagreement === false));
    writeJsonl('val_disagreement.jsonl', val.filter((row) => row.is_disagreement === true));
  }
  if (args.provider === 'consensus') writeJsonl('disagreements.jsonl', disagreements);
  writeFileSync(join(args.out, 'label2id.json'), JSON.stringify(schema, null, 2) + '\n', 'utf8');

  const distOf = (data: FTRow[], key: keyof FTRow) => {
    const m = new Map<string, number>();
    for (const r of data) {
      const v = r[key];
      const items = Array.isArray(v) ? v : [v];
      for (const it of items) {
        if (typeof it === 'string') m.set(it, (m.get(it) ?? 0) + 1);
        else if (typeof it === 'boolean') m.set(String(it), (m.get(String(it)) ?? 0) + 1);
      }
    }
    return Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]));
  };
  const nchunkDist = (() => {
    const m: Record<string, number> = { '1': 0, '2': 0, '3': 0, '4+': 0 };
    for (const r of rows) {
      const k = r.n_chunks >= 4 ? '4+' : String(r.n_chunks);
      m[k]++;
    }
    return m;
  })();
  const realTokenLens = rows.filter((r) => r.token_len !== null).map((r) => r.token_len as number);
  const stats = {
    generated_at: new Date().toISOString(),
    model_target: 'bge-m3 (8192 token)',
    tokenization: chunker.mode,
    chunk_budget: meta.budget,
    val_ratio_pct: args.valRatio,
    seed: args.seed,
    split: {
      strategy: 'domain-grouped-stratified',
      train_domains: new Set(train.map((r) => r.domain || r.id)).size,
      val_domains: new Set(val.map((r) => r.domain || r.id)).size,
      overlap_domains: [...new Set(train.map((r) => r.domain || r.id))]
        .filter((domain) => new Set(val.map((r) => r.domain || r.id)).has(domain)).length,
    },
    counts: {
      all: rows.length,
      train: train.length,
      val: val.length,
      ...(comparisonProvider ? {
        train_consensus: train.filter((row) => row.is_disagreement === false).length,
        train_disagreement: train.filter((row) => row.is_disagreement === true).length,
        val_consensus: val.filter((row) => row.is_disagreement === false).length,
        val_disagreement: val.filter((row) => row.is_disagreement === true).length,
      } : {}),
    },
    disagreements: disagreements.length,
    chunks: {
      n_chunks_dist: nchunkDist,
      overflow: rows.filter((r) => r.overflow).length,
      max_n_chunks: Math.max(...rows.map((r) => r.n_chunks)),
    },
    char_len_buckets: buckets(rows.map((r) => r.char_len), CHAR_EDGES),
    token_len_buckets: realTokenLens.length ? buckets(realTokenLens, TOKEN_EDGES) : null,
    labels: {
      is_asset: { classes: schema.labels.is_asset.classes, dist_all: distOf(rows, 'is_asset'), dist_train: distOf(train, 'is_asset'), dist_val: distOf(val, 'is_asset') },
      asset_type: { classes: schema.labels.asset_type.classes, dist_all: distOf(rows, 'asset_type') },
      is_discovery: { classes: schema.labels.is_discovery.classes, dist_all: distOf(rows, 'is_discovery') },
      discovery_type: { classes: schema.labels.discovery_type.classes, dist_all: distOf(rows, 'discovery_type') },
      role: { classes: schema.labels.role.classes, dist_all: distOf(rows, 'role') },
      ...(comparisonProvider ? {
        is_disagreement: {
          classes: ['false', 'true'],
          dist_all: distOf(rows, 'is_disagreement'),
          dist_train: distOf(train, 'is_disagreement'),
          dist_val: distOf(val, 'is_disagreement'),
        },
      } : {}),
    },
  };
  writeFileSync(join(args.out, 'stats.json'), JSON.stringify(stats, null, 2) + '\n', 'utf8');
  writeFileSync(join(args.out, 'README.md'), datasetReadme(stats, schema), 'utf8');

  console.log(pc.cyan(`[dataset] 完成：样本 ${rows.length} → train ${train.length} / val ${val.length} | overflow ${stats.chunks.overflow} | 最多 ${stats.chunks.max_n_chunks} 块 | 模式 ${chunker.mode} | 输出 ${args.out}`));
  console.log(pc.dim(`  n_chunks 分布: ${JSON.stringify(stats.chunks.n_chunks_dist)}`));
  console.log(pc.dim(`  is_asset 分布(all): ${JSON.stringify(stats.labels.is_asset.dist_all)}`));
  console.log(pc.dim(`  类目数: is_asset ${schema.labels.is_asset.classes.length} / asset_type ${schema.labels.asset_type.classes.length} / is_discovery ${schema.labels.is_discovery.classes.length} / discovery_type ${schema.labels.discovery_type.classes.length} / role ${schema.labels.role.classes.length}`));
  console.log(pc.dim(`  产物: all.jsonl train.jsonl val.jsonl${comparisonProvider ? ' train_consensus.jsonl train_disagreement.jsonl val_consensus.jsonl val_disagreement.jsonl' : ''}${args.provider === 'consensus' ? ' disagreements.jsonl' : ''} label2id.json stats.json README.md`));
}

function datasetReadme(stats: any, schema: LabelSchema): string {
  return `# 微调数据集（新网站分类，5 维分类，分块版）

由 \`npm run dataset\` 从 \`pages\` + \`page_labels\` 生成。

## 输入（分块）
- 每行 \`chunks: string[]\`：整页正文按 bge-m3 token 预算（${stats.chunk_budget}）+ 句界切成若干块；\`chunks.join("") === text\`（全文）。
- 每块经 bge-m3 tokenize 后 ≤ ${stats.chunk_budget} token（模型加 <s></s> 后 ≤ 8192）。
- **短页**（token_len ≤ 预算）：\`chunks=[全文]\`，单次前向，与单块模型等价。
- **长页**（多块）：逐块 bge-m3 编码后 mean-pool（或 attention）得文档向量 → 5 个分类头。
- 分词模式：\`${stats.tokenization}\`。

## 输出（5 维）
| 维度 | 类型 | 类目 |
|---|---|---|
| is_asset | single(boolean) | ${schema.labels.is_asset.classes.join(' / ')} |
| asset_type | single(nullable) | ${schema.labels.asset_type.classes.join(' / ')} |
| is_discovery | single(boolean) | ${schema.labels.is_discovery.classes.join(' / ')} |
| discovery_type | single(nullable) | ${schema.labels.discovery_type.classes.join(' / ')} |
| role | single (nullable) | ${schema.labels.role.classes.join(' / ')} |

类目已排序，**id = 在 label2id.json 对应 classes 数组里的下标**。

## 编码
- single：\`y = classes.indexOf(value)\`；boolean 转为 \`"true"\` / \`"false"\`。
- nullable single：为 null 时训练 mask 该样本的对应头。

## 规模
- 总 ${stats.counts.all} / train ${stats.counts.train} / val ${stats.counts.val}（按 domain 分组且近似保持 5 维组合分布，${stats.val_ratio_pct}%，seed ${stats.seed}）
- train domain ${stats.split.train_domains} / val domain ${stats.split.val_domains} / domain overlap ${stats.split.overlap_domains}
- 双模型有分歧、需人工复核：${stats.disagreements}（\`disagreements.jsonl\`，不进入 consensus train/val）
- overflow（需 pooling）${stats.chunks.overflow} 页；n_chunks 分布 ${JSON.stringify(stats.chunks.n_chunks_dist)}
- 字符长度分桶 ${JSON.stringify(stats.char_len_buckets)}${stats.token_len_buckets ? `\n- token 长度分桶 ${JSON.stringify(stats.token_len_buckets)}` : ''}

## 重跑
\`\`\`bash
npm run dataset -- --val-ratio 10 --seed 42
npm run dataset -- --provider consensus      # 默认：只保留两模型五字段完全一致样本
npm run dataset -- --provider deepseek-pro   # 也可生成单模型数据集
npm run dataset -- --no-tokenizer      # 强制字符降级（无网/不装 tokenizer）
\`\`\`
`;
}

main().catch((e) => {
  if (e instanceof ArgError) console.error(pc.red(e.message));
  else console.error(pc.red(`致命错误: ${e.stack ?? e}`));
  process.exit(1);
});
