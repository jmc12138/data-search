import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';

/* ============================================================
 * 微调数据集构建：pages(正文) + page_labels(5 维标签) → bge-m3 微调数据集。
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
  keep: string;
  qwl_layers: string[];
  role: string | null;
  seed_value: string;
  signal_domains: string[];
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

/** 把 DB 里的 JSON 数组字符串解析为 string[]；非法/空返回 []。 */
export function parseList(v: string | null | undefined): string[] {
  if (!v) return [];
  try {
    const p = JSON.parse(v);
    if (!Array.isArray(p)) return [];
    return p.filter((x): x is string => typeof x === 'string');
  } catch {
    return [];
  }
}

/** 从样本派生 5 维 schema（类目从数据来、排序，保证 id 稳定）。 */
export function buildSchema(rows: FTRow[], meta: ChunkMeta): LabelSchema {
  const single = (key: keyof FTRow, nullable = false): DimSpec => {
    const set = new Set<string>();
    for (const r of rows) {
      const v = r[key];
      if (typeof v === 'string') set.add(v);
    }
    return { type: 'single', nullable, classes: [...set].sort() };
  };
  const multi = (key: keyof FTRow): DimSpec => {
    const set = new Set<string>();
    for (const r of rows) {
      const arr = r[key];
      if (Array.isArray(arr)) for (const x of arr) if (typeof x === 'string') set.add(x);
    }
    return { type: 'multi', classes: [...set].sort() };
  };
  return {
    input: {
      field: 'chunks',
      encoding: `每行 chunks: string[]；每块按 unit token 之和 ≤ ${meta.budget} 打包（Σ 过估 + 余量保证训练侧整块 encode ≤ ${MODEL_CONTEXT_TOKENS}）。chunks.join("") === text（全文）。`,
      chunk_budget_tokens: meta.budget,
      model_context_tokens: MODEL_CONTEXT_TOKENS,
      tokenization: meta.mode,
      short_page: 'token_len ≤ budget → chunks=[全文]，单次前向（与单块模型等价）。',
      long_page: '多块 → 逐块 bge-m3 编码后 mean-pool（或 attention）得文档向量 → 5 个分类头。',
      token_len_field: '全文 bge-m3 token 数；char-fallback 模式为 null。',
      note: meta.note,
    },
    labels: {
      keep: single('keep'),
      qwl_layers: multi('qwl_layers'),
      role: single('role', true),
      seed_value: single('seed_value'),
      signal_domains: multi('signal_domains'),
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

/* ---------------- 主流程 ---------------- */

interface Args {
  db: string;
  out: string;
  budget: number;
  valRatio: number; // 百分比，如 10
  seed: number;
  limit: number; // 0 = 全部
  noTokenizer: boolean; // 强制字符降级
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
  }
  return a;
}

interface RawRow {
  url_hash: string;
  domain: string | null;
  title: string | null;
  text: string | null;
  keep: string | null;
  qwl_layers: string | null;
  role: string | null;
  seed_value: string | null;
  signal_domains: string | null;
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
  const limitSql = args.limit > 0 ? `LIMIT ${args.limit}` : '';
  const raw = db
    .prepare(
      `SELECT p.url_hash, p.domain, p.title, p.text, l.keep, l.qwl_layers, l.role, l.seed_value, l.signal_domains
       FROM page_labels l JOIN pages p ON p.url_hash = l.url_hash
       WHERE p.text IS NOT NULL AND length(p.text) > 0
       ORDER BY p.url_hash ${limitSql}`,
    )
    .all() as RawRow[];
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
      keep: r.keep ?? 'borderline',
      qwl_layers: parseList(r.qwl_layers),
      role: r.role && r.role.trim() ? r.role.trim() : null,
      seed_value: r.seed_value ?? 'dead_end',
      signal_domains: parseList(r.signal_domains),
      token_len: tokenLen,
      char_len: text.length,
      overflow: chunks.length > 1,
      chunks,
      n_chunks: chunks.length,
    });
    if ((idx + 1) % 500 === 0) console.log(pc.dim(`  …分块 ${idx + 1}/${raw.length}`));
  }

  if (!rows.length) {
    console.error(pc.red('没有可用样本（pages 需有正文，page_labels 需已打标）。先跑 search + classify。'));
    process.exit(1);
  }

  const schema = buildSchema(rows, meta);
  const { train, val } = stratifiedSplit(rows, (r) => r.keep, args.valRatio, args.seed);

  mkdirSync(args.out, { recursive: true });
  const writeJsonl = (name: string, data: FTRow[]) =>
    writeFileSync(join(args.out, name), data.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  writeJsonl('all.jsonl', rows);
  writeJsonl('train.jsonl', train);
  writeJsonl('val.jsonl', val);
  writeFileSync(join(args.out, 'label2id.json'), JSON.stringify(schema, null, 2) + '\n', 'utf8');

  const distOf = (data: FTRow[], key: keyof FTRow) => {
    const m = new Map<string, number>();
    for (const r of data) {
      const v = r[key];
      const items = Array.isArray(v) ? v : [v];
      for (const it of items) if (typeof it === 'string') m.set(it, (m.get(it) ?? 0) + 1);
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
    counts: { all: rows.length, train: train.length, val: val.length },
    chunks: {
      n_chunks_dist: nchunkDist,
      overflow: rows.filter((r) => r.overflow).length,
      max_n_chunks: Math.max(...rows.map((r) => r.n_chunks)),
    },
    char_len_buckets: buckets(rows.map((r) => r.char_len), CHAR_EDGES),
    token_len_buckets: realTokenLens.length ? buckets(realTokenLens, TOKEN_EDGES) : null,
    labels: {
      keep: { classes: schema.labels.keep.classes, dist_all: distOf(rows, 'keep'), dist_train: distOf(train, 'keep'), dist_val: distOf(val, 'keep') },
      qwl_layers: { classes: schema.labels.qwl_layers.classes, dist_all: distOf(rows, 'qwl_layers') },
      role: { classes: schema.labels.role.classes, dist_all: distOf(rows, 'role') },
      seed_value: { classes: schema.labels.seed_value.classes, dist_all: distOf(rows, 'seed_value') },
      signal_domains: { classes: schema.labels.signal_domains.classes, dist_all: distOf(rows, 'signal_domains') },
    },
  };
  writeFileSync(join(args.out, 'stats.json'), JSON.stringify(stats, null, 2) + '\n', 'utf8');
  writeFileSync(join(args.out, 'README.md'), datasetReadme(stats, schema), 'utf8');

  console.log(pc.cyan(`[dataset] 完成：样本 ${rows.length} → train ${train.length} / val ${val.length} | overflow ${stats.chunks.overflow} | 最多 ${stats.chunks.max_n_chunks} 块 | 模式 ${chunker.mode} | 输出 ${args.out}`));
  console.log(pc.dim(`  n_chunks 分布: ${JSON.stringify(stats.chunks.n_chunks_dist)}`));
  console.log(pc.dim(`  keep 分布(all): ${JSON.stringify(stats.labels.keep.dist_all)}`));
  console.log(pc.dim(`  类目数: keep ${schema.labels.keep.classes.length} / qwl ${schema.labels.qwl_layers.classes.length} / role ${schema.labels.role.classes.length} / seed ${schema.labels.seed_value.classes.length} / signal ${schema.labels.signal_domains.classes.length}`));
  console.log(pc.dim(`  产物: all.jsonl train.jsonl val.jsonl label2id.json stats.json README.md`));
}

function datasetReadme(stats: any, schema: LabelSchema): string {
  return `# 微调数据集（bge-m3，5 维分类，分块版）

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
| keep | single | ${schema.labels.keep.classes.join(' / ')} |
| qwl_layers | multi | ${schema.labels.qwl_layers.classes.join(' / ')} |
| role | single (nullable) | ${schema.labels.role.classes.join(' / ')} |
| seed_value | single | ${schema.labels.seed_value.classes.join(' / ')} |
| signal_domains | multi | ${schema.labels.signal_domains.classes.join(' / ')} |

类目已排序，**id = 在 label2id.json 对应 classes 数组里的下标**。

## 编码
- single：\`y = classes.indexOf(value)\`（role 为 null 时训练 mask 该样本的 role 头）
- multi：\`y = classes.map(c => value.includes(c) ? 1 : 0)\`（multi-hot）

## 规模
- 总 ${stats.counts.all} / train ${stats.counts.train} / val ${stats.counts.val}（按 keep 分层 ${stats.val_ratio_pct}%，seed ${stats.seed}）
- overflow（需 pooling）${stats.chunks.overflow} 页；n_chunks 分布 ${JSON.stringify(stats.chunks.n_chunks_dist)}
- 字符长度分桶 ${JSON.stringify(stats.char_len_buckets)}${stats.token_len_buckets ? `\n- token 长度分桶 ${JSON.stringify(stats.token_len_buckets)}` : ''}

## 重跑
\`\`\`bash
npm run dataset -- --val-ratio 10 --seed 42
npm run dataset -- --no-tokenizer      # 强制字符降级（无网/不装 tokenizer）
\`\`\`
`;
}

main().catch((e) => {
  if (e instanceof ArgError) console.error(pc.red(e.message));
  else console.error(pc.red(`致命错误: ${e.stack ?? e}`));
  process.exit(1);
});
