import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pc from 'picocolors';
import { settings } from './config.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { isMainModule } from './main-module.js';
import { LABEL_CONTRACT } from './label-contract.js';
import { loadDatasetSelection } from './dataset/queries.js';
import {
  CHUNK_BUDGET,
  FALLBACK_BUDGET_ASCII,
  FALLBACK_BUDGET_CJK,
  MODEL_CONTEXT_TOKENS,
  charBudgetFor,
  composeText,
  isCjk,
  makeBgeChunker,
  makeBgeChunkerWithTokenizer,
  makeFallbackChunker,
  packChunks,
  splitUnits,
  type Chunker,
} from './dataset/chunking.js';
import {
  groupedStratifiedSplit,
  mulberry32,
  seededShuffle,
} from './dataset/split.js';

export {
  CHUNK_BUDGET,
  FALLBACK_BUDGET_ASCII,
  FALLBACK_BUDGET_CJK,
  MODEL_CONTEXT_TOKENS,
  charBudgetFor,
  composeText,
  groupedStratifiedSplit,
  isCjk,
  makeBgeChunker,
  makeBgeChunkerWithTokenizer,
  makeFallbackChunker,
  mulberry32,
  packChunks,
  seededShuffle,
  splitUnits,
};
export type { Chunker };

/* ============================================================
 * 微调数据集构建：pages(正文) + page_labels(新 5 维标签) → embedding 模型微调数据集。
 * 输入：整页正文（不再字符截断），按 bge-m3 真 token 预算 + 句界切成 chunks[]。
 * 输出：5 维分类标签。训练侧对 chunks 逐块编码后 mean-pool → 5 个分类头。
 * 目标模型 bge-m3（XLM-RoBERTa，8192 token 编码器）。
 * 用法：npm run dataset -- [--db path] [--out dir] [--budget N] [--val-ratio P] [--seed N] [--limit N]
 *
 * 管线全貌：expand(关键词) → search(抓取+渲染) → classify(打标签) → dataset(本模块)
 * ============================================================ */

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
    labels: Object.fromEntries(
      LABEL_CONTRACT.dimensions.map((dimension) => {
        const spec = LABEL_CONTRACT.labels[dimension];
        return [dimension, single(spec.classes, spec.nullable)];
      }),
    ) as LabelSchema['labels'],
  };
}

/* ---------------- 主流程 ---------------- */

export interface DatasetArgs {
  db: string;
  out: string;
  budget: number;
  valRatio: number; // 百分比，如 10
  seed: number;
  limit: number; // 0 = 全部
  noTokenizer: boolean; // 强制字符降级
  provider: string;
}

export function parseDatasetArgs(argv: string[]): DatasetArgs {
  const a: DatasetArgs = {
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
  const args = parseDatasetArgs(process.argv.slice(2));

  console.log(pc.cyan('[dataset] 初始化分块器…'));
  const chunker: Chunker = args.noTokenizer ? makeFallbackChunker() : (await makeBgeChunker(args.budget)) ?? makeFallbackChunker();
  const meta: ChunkMeta =
    chunker.mode === 'bge-m3'
      ? { mode: 'bge-m3', budget: args.budget, note: '句界 + bge-m3 token 预算打包；国内走 hf-mirror。' }
      : { mode: 'char-fallback', budget: FALLBACK_BUDGET_CJK, note: '无 tokenizer：按 CJK≤6000/ASCII≤24000 字符预算打包（安全上界，偏保守）。' };
  console.log(pc.dim(`  分块模式: ${chunker.mode}${chunker.mode === 'bge-m3' ? ` | 预算 ${args.budget} token/块` : ` | 预算 CJK ${FALLBACK_BUDGET_CJK}/ASCII ${FALLBACK_BUDGET_ASCII} 字符/块`}`));

  const { raw, disagreements, comparisonProvider } = loadDatasetSelection(
    args.db,
    args.provider,
    args.limit,
  );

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

if (isMainModule(import.meta.url)) main().catch((e) => {
  if (e instanceof ArgError) console.error(pc.red(e.message));
  else console.error(pc.red(`致命错误: ${e.stack ?? e}`));
  process.exit(1);
});
