import pc from 'picocolors';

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

/** 分块器：real（bge-m3 tokenizer）或 fallback（字符预算）。 */
export interface Chunker {
  mode: 'bge-m3' | 'char-fallback';
  /** 把全文切成 ≤ 预算的若干块；顺带返回全文 token 数（fallback 为 null），避免外层重复 encode。 */
  chunk(text: string): { chunks: string[]; hardSplit: boolean; tokenLen: number | null };
}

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
  measurePieces: (pieces: string[]) => number[] = (pieces) => pieces.map((piece) => piece.length),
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
      const pieceLengths = measurePieces(pieces);
      // 硬切后的 cur 继续使用调用方的计量单位，不能把 token 与字符混算。
      for (let p = 0; p < pieces.length - 1; p++) chunks.push(pieces[p]);
      const last = pieces[pieces.length - 1] ?? '';
      cur = last;
      curN = pieceLengths[pieces.length - 1] ?? 0;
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
export async function makeBgeChunker(budget = CHUNK_BUDGET): Promise<Chunker | null> {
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

  return makeBgeChunkerWithTokenizer(tok, budget);
}

export function makeBgeChunkerWithTokenizer(tok: any, budget = CHUNK_BUDGET): Chunker {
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
    const cb = Math.max(1, Math.floor(charBudgetFor(s) * budget / CHUNK_BUDGET));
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
      const { chunks, hardSplit } = packChunks(
        units,
        lens,
        budget,
        splitOver,
        batchLens,
      );
      return { chunks, hardSplit, tokenLen };
    },
  };
}
