import { describe, it, expect } from 'vitest';
import {
  cosineSim,
  meanVector,
  similarityToScore,
  SemanticScorer,
  withEmbedCache,
  type Embedder,
} from '../src/frontier/semantic.js';

describe('cosineSim', () => {
  it('相同方向 = 1，正交 = 0，反向 = -1', () => {
    expect(cosineSim([1, 0], [2, 0])).toBeCloseTo(1);
    expect(cosineSim([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSim([1, 0], [-1, 0])).toBeCloseTo(-1);
  });
  it('零向量 → 0', () => {
    expect(cosineSim([0, 0], [1, 1])).toBe(0);
  });
});

describe('meanVector', () => {
  it('逐维均值', () => {
    expect(meanVector([[1, 3], [3, 1]])).toEqual([2, 2]);
  });
  it('空输入 → 空', () => {
    expect(meanVector([])).toEqual([]);
  });
});

describe('similarityToScore', () => {
  it('把 [-1,1] 映射到 [0,1]', () => {
    expect(similarityToScore(1)).toBeCloseTo(1);
    expect(similarityToScore(0)).toBeCloseTo(0.5);
    expect(similarityToScore(-1)).toBeCloseTo(0);
  });
});

// 用一个玩具 embedder：关键词 → 单位向量，验证质心与相关度逻辑（不触发模型下载）。
const toy: Embedder = async (texts) =>
  texts.map((t) => {
    const s = t.toLowerCase();
    if (s.includes('sdr') || s.includes('radio') || s.includes('receiver')) return [1, 0];
    if (s.includes('cooking') || s.includes('recipe')) return [0, 1];
    return [0.5, 0.5];
  });

describe('SemanticScorer', () => {
  it('质心贴近主题；相关文本得分高、无关文本得分低', async () => {
    const scorer = await SemanticScorer.create(toy, ['sdr', 'radio receiver']);
    expect(scorer.ready()).toBe(true);
    const relevant = await scorer.relevance('WebSDR radio receiver list');
    const irrelevant = await scorer.relevance('cooking recipe blog');
    expect(relevant).toBeGreaterThan(irrelevant);
    expect(relevant).toBeGreaterThan(0.9);
  });

  it('relevanceBatch 与逐条一致', async () => {
    const scorer = await SemanticScorer.create(toy, ['sdr']);
    const batch = await scorer.relevanceBatch(['sdr receiver', 'cooking recipe']);
    expect(batch[0]).toBeGreaterThan(batch[1]);
  });

  it('空文本 → 0', async () => {
    const scorer = await SemanticScorer.create(toy, ['sdr']);
    expect(await scorer.relevance('   ')).toBe(0);
  });

  it('relevanceBatch 空白文本与 relevance 一致记 0，不进前向', async () => {
    const seen: string[] = [];
    const spy: Embedder = async (texts) => {
      seen.push(...texts);
      return toy(texts);
    };
    const scorer = await SemanticScorer.create(spy, ['sdr']);
    seen.length = 0;
    const batch = await scorer.relevanceBatch(['sdr receiver', '   ', '']);
    expect(batch[1]).toBe(0);
    expect(batch[2]).toBe(0);
    expect(seen).toEqual(['sdr receiver']); // 空白项未送入 embedder
  });
});

describe('withEmbedCache', () => {
  it('命中缓存不再前向；未命中去重后批量前向；输出与输入一一对应', async () => {
    const forwarded: string[][] = [];
    const inner: Embedder = async (texts) => {
      forwarded.push([...texts]);
      return texts.map((t) => [t.length, 0]);
    };
    const embed = withEmbedCache(inner);
    expect(await embed(['aa', 'b', 'aa'])).toEqual([[2, 0], [1, 0], [2, 0]]);
    expect(forwarded).toEqual([['aa', 'b']]); // 重复文本只前向一次
    expect(await embed(['b', 'ccc'])).toEqual([[1, 0], [3, 0]]);
    expect(forwarded).toEqual([['aa', 'b'], ['ccc']]); // 'b' 命中缓存
  });

  it('超过上限按 LRU 淘汰最旧', async () => {
    const forwarded: string[] = [];
    const inner: Embedder = async (texts) => {
      forwarded.push(...texts);
      return texts.map(() => [1]);
    };
    const embed = withEmbedCache(inner, 2);
    await embed(['a', 'b']);
    await embed(['a']); // 触碰 'a' → 'b' 成为最旧
    await embed(['c']); // 淘汰 'b'
    await embed(['b']);
    expect(forwarded).toEqual(['a', 'b', 'c', 'b']);
  });

  it('单批新文本超过容量时仍返回真实向量（不因自驱逐退化成空向量）', async () => {
    const inner: Embedder = async (texts) => texts.map((t) => [t.length]);
    const embed = withEmbedCache(inner, 2);
    const vecs = await embed(['a', 'bb', 'ccc', 'dddd']); // 4 个新文本 > 容量 2
    expect(vecs).toEqual([[1], [2], [3], [4]]);
  });

  it('embedder 返回向量数不足时抛错（不静默填空）', async () => {
    const inner: Embedder = async () => [[1]];
    const embed = withEmbedCache(inner);
    await expect(embed(['a', 'b'])).rejects.toThrow(/向量/);
  });
});
