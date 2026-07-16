import pc from 'picocolors';
import pLimit from 'p-limit';
import { settings } from '../config.js';

/** 把文本批量编码成稠密向量（bge-m3）。加载失败时上层回退到词面相关度。 */
export type Embedder = (texts: string[]) => Promise<number[][]>;

/** 余弦相似度；任一零向量返回 0。 */
export function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 逐维均值向量（质心）。空输入返回空向量。 */
export function meanVector(vectors: number[][]): number[] {
  if (!vectors.length) return [];
  const dim = vectors[0].length;
  const out = new Array<number>(dim).fill(0);
  for (const v of vectors) {
    for (let i = 0; i < dim; i++) out[i] += v[i] ?? 0;
  }
  for (let i = 0; i < dim; i++) out[i] /= vectors.length;
  return out;
}

/** 把 [-1,1] 的余弦相似度线性映射到 [0,1] 的相关度分。 */
export function similarityToScore(sim: number): number {
  const s = (sim + 1) / 2;
  return s < 0 ? 0 : s > 1 ? 1 : s;
}

/**
 * 主题质心相关度评分器：用一组主题短语的向量均值作为质心，
 * 候选链接上下文（anchor + URL 词）越贴近质心，semantic 分越高。
 */
export class SemanticScorer {
  private centroid: number[] = [];

  private constructor(private readonly embed: Embedder) {}

  /** 用主题短语构建质心；embed 失败时抛错，交由 tryCreate 处理。 */
  static async create(embed: Embedder, topics: readonly string[]): Promise<SemanticScorer> {
    const scorer = new SemanticScorer(embed);
    const vecs = await embed([...topics]);
    scorer.centroid = meanVector(vecs);
    return scorer;
  }

  ready(): boolean {
    return this.centroid.length > 0;
  }

  /** 候选文本与主题质心的相关度（0~1）。 */
  async relevance(text: string): Promise<number> {
    if (!this.ready() || !text.trim()) return 0;
    const [v] = await this.embed([text]);
    if (!v) return 0;
    return similarityToScore(cosineSim(v, this.centroid));
  }

  /** 批量相关度，供一页多外链一次编码。空白文本与 relevance() 一致记 0，不进前向。 */
  async relevanceBatch(texts: string[]): Promise<number[]> {
    if (!this.ready() || !texts.length) return texts.map(() => 0);
    const out = texts.map(() => 0);
    const idx: number[] = [];
    const nonEmpty: string[] = [];
    texts.forEach((t, i) => {
      if (t.trim()) {
        idx.push(i);
        nonEmpty.push(t);
      }
    });
    if (nonEmpty.length) {
      const vecs = await this.embed(nonEmpty);
      vecs.forEach((v, j) => {
        out[idx[j]] = similarityToScore(cosineSim(v, this.centroid));
      });
    }
    return out;
  }
}

/** 嵌入 LRU 缓存上限（锚文本 "Home"/"About" 等高频重复，命中即省一次前向）。 */
export const EMBED_CACHE_MAX = 4096;

/** 单次前向的文本数上限（大页外链分块前向，避免单次巨型 forward 长时间吃满 CPU）。 */
export const EMBED_FORWARD_BATCH = 16;

/** 全局同时在飞的前向数上限：与抓取 worker 数解耦，防几十个并发 BGE 推理饿死事件循环/HTTP。 */
export const EMBED_CONCURRENCY = 2;

/**
 * 给 embedder 套 LRU 缓存：命中的文本不再前向，未命中的去重后一次批量前向。
 * 返回向量与输入一一对应（含重复文本）。
 */
export function withEmbedCache(embed: Embedder, max: number = EMBED_CACHE_MAX): Embedder {
  const cache = new Map<string, number[]>();
  const touch = (key: string, value: number[]): void => {
    cache.delete(key);
    cache.set(key, value);
  };
  return async (texts: string[]) => {
    const missing: string[] = [];
    const missingSet = new Set<string>();
    for (const t of texts) {
      const hit = cache.get(t);
      if (hit) touch(t, hit);
      else if (!missingSet.has(t)) {
        missingSet.add(t);
        missing.push(t);
      }
    }
    // 先把命中项固定到 resolved，再写缓存/驱逐：即使本批新文本多到把刚算的项驱逐出去，
    // 返回给调用方的仍是真实向量（不会退化成空向量/中位分）。
    const resolved = new Map<string, number[]>();
    for (const t of texts) {
      const hit = cache.get(t);
      if (hit) resolved.set(t, hit);
    }
    if (missing.length) {
      const vecs = await embed(missing);
      if (vecs.length !== missing.length) {
        throw new Error(`embedder 返回 ${vecs.length} 个向量，期望 ${missing.length}`);
      }
      missing.forEach((t, i) => {
        resolved.set(t, vecs[i]);
        cache.set(t, vecs[i]);
      });
      while (cache.size > max) cache.delete(cache.keys().next().value as string);
    }
    return texts.map((t) => resolved.get(t)!);
  };
}

/**
 * 加载 bge-m3 embedder：推理跑在 worker 线程（src/frontier/bge-worker.ts），主线程只做消息 RPC。
 * onnxruntime-node 前向是同步原生调用，放主线程会阻塞事件循环、拖停 fetch/定时器。
 * 与 dataset/chunking.ts 一致：加载失败返回 null，上层降级为词面相关度。
 * 仅在真正跑 focus-crawl 时调用，单测不触发下载。
 */
export async function makeBgeEmbedder(): Promise<Embedder | null> {
  try {
    const { Worker } = await import('node:worker_threads');
    const { fileURLToPath } = await import('node:url');
    // tsx 下加载 .ts：主线程的 tsx 钩子不随 worker 线程继承（execArgv 注入 --import 也不生效），
    // 用 eval 引导代码在子线程内注册 tsx 再加载；编译产物环境直接加载 .js。
    const isTs = import.meta.url.endsWith('.ts');
    const worker = isTs
      ? new Worker(
          `require('tsx/cjs/api').register(); require(${JSON.stringify(
            fileURLToPath(new URL('./bge-worker.ts', import.meta.url)),
          )});`,
          { eval: true },
        )
      : new Worker(new URL('./bge-worker.js', import.meta.url));
    type Pending = { resolve: (v: number[][]) => void; reject: (e: Error) => void };
    const pending = new Map<number, Pending>();
    let dead: Error | null = null;
    const failAll = (e: Error): void => {
      dead = e;
      for (const p of pending.values()) p.reject(e);
      pending.clear();
      worker.unref();
    };
    const ready = new Promise<void>((resolve, reject) => {
      worker.once('message', (m: { type?: string; error?: string }) => {
        if (m?.type === 'ready' && !m.error) resolve();
        else reject(new Error(m?.error ?? 'bge worker 初始化失败'));
      });
      worker.once('error', (e) => reject(e as Error));
    });
    worker.on('message', (m: { id?: number; vectors?: number[][]; error?: string }) => {
      if (m?.id === undefined) return;
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (pending.size === 0) worker.unref(); // 无在飞 RPC 时不阻止进程退出
      if (m.vectors) p.resolve(m.vectors);
      else p.reject(new Error(m.error ?? 'bge worker 推理失败'));
    });
    worker.on('error', (e) => failAll(e as Error));
    worker.on('exit', (code) => failAll(new Error(`bge worker 退出（code ${code}）`)));
    await ready;
    worker.unref();
    let nextId = 0;
    const rpc = (texts: string[]): Promise<number[][]> => {
      if (dead) return Promise.reject(dead);
      return new Promise<number[][]>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        if (pending.size === 1) worker.ref(); // 有在飞 RPC 时保持进程存活直到回包
        worker.postMessage({ id, texts });
      });
    };
    // 分块 + 全局并发闸：单页几百外链拆成小批发给 worker，主线程始终响应。
    const gate = pLimit(EMBED_CONCURRENCY);
    const embed: Embedder = async (texts: string[]) => {
      if (!texts.length) return [];
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_FORWARD_BATCH) {
        const part = texts.slice(i, i + EMBED_FORWARD_BATCH);
        out.push(...(await gate(() => rpc(part))));
      }
      return out;
    };
    return withEmbedCache(embed);
  } catch (e) {
    console.warn(
      pc.yellow(`[frontier] bge-m3 加载失败，语义相关度降级为词面匹配：${(e as Error)?.message ?? e}`),
    );
    return null;
  }
}

/** 便捷入口：加载 embedder + 用 config 主题词建质心；不可用返回 null。 */
export async function makeSemanticScorer(): Promise<SemanticScorer | null> {
  const embed = await makeBgeEmbedder();
  if (!embed) return null;
  try {
    return await SemanticScorer.create(embed, settings.FRONTIER.TOPIC_KEYWORDS);
  } catch (e) {
    console.warn(pc.yellow(`[frontier] 质心构建失败，降级词面匹配：${(e as Error)?.message ?? e}`));
    return null;
  }
}
