import { describe, it, expect } from 'vitest';
import {
  roleScore,
  parentValue,
  urlPrior,
  lexicalRelevance,
  scoreCandidate,
} from '../src/frontier/scorer.js';

describe('roleScore', () => {
  it('directory/forum 高于 shop/other', () => {
    expect(roleScore('directory')).toBeGreaterThan(roleScore('shop'));
    expect(roleScore('forum')).toBeGreaterThan(roleScore('other'));
  });
  it('未知/空 role → 中性低分', () => {
    expect(roleScore(null)).toBeCloseTo(0.2);
    expect(roleScore('nonsense')).toBeCloseTo(0.2);
  });
});

describe('parentValue', () => {
  it('发现跳板父页价值高', () => {
    expect(parentValue({ classified: true, isDiscovery: true, role: 'directory' })).toBeGreaterThan(0.8);
  });
  it('未分类父页 = 继承 priority × 衰减', () => {
    expect(parentValue({ classified: false, priority: 0.8 })).toBeCloseTo(0.8 * 0.7);
  });
  it('shop 且非资产非发现 → 低价值', () => {
    expect(parentValue({ classified: true, role: 'shop' })).toBeLessThan(0.2);
  });
});

describe('urlPrior', () => {
  it('黑名单域归零', () => {
    expect(urlPrior({ url: 'https://youtube.com/watch?v=1' })).toBe(0);
    expect(urlPrior({ url: 'https://m.youtube.com/x' })).toBe(0);
  });
  it('枢纽域抬升', () => {
    expect(urlPrior({ url: 'https://websdr.org/' })).toBeGreaterThan(0.7);
  });
  it('登录/购物负向关键词降低', () => {
    expect(urlPrior({ url: 'https://foo.com/login' })).toBeLessThan(0.3);
  });
  it('列表/目录正向关键词提升', () => {
    expect(urlPrior({ url: 'https://foo.com/sdr/receivers/list' })).toBeGreaterThan(0.3);
  });
});

describe('lexicalRelevance', () => {
  it('主题词密集 → 高相关', () => {
    expect(lexicalRelevance({ url: 'https://x.com/kiwisdr', anchor: 'WebSDR receiver list' })).toBeCloseTo(1, 1);
  });
  it('无关 → 0', () => {
    expect(lexicalRelevance({ url: 'https://x.com/blog/cooking', anchor: 'recipes' })).toBe(0);
  });
});

describe('scoreCandidate', () => {
  it('发现目录父页 + 相关目录链接 → 高优先级', () => {
    const r = scoreCandidate(
      { url: 'https://websdr.org/stations', anchor: 'WebSDR stations directory' },
      { classified: true, isDiscovery: true, role: 'directory' },
      { depth: 1, siteDoneCount: 0 },
    );
    expect(r.priority).toBeGreaterThan(0.6);
  });

  it('黑名单链接 → urlPrior=0，整体被压低', () => {
    const good = scoreCandidate(
      { url: 'https://sdr.hu/x', anchor: 'sdr' },
      { classified: true, role: 'directory' },
      { depth: 1, siteDoneCount: 0 },
    );
    const bad = scoreCandidate(
      { url: 'https://youtube.com/x', anchor: 'sdr' },
      { classified: true, role: 'directory' },
      { depth: 1, siteDoneCount: 0 },
    );
    expect(bad.urlPrior).toBe(0);
    expect(bad.priority).toBeLessThan(good.priority);
  });

  it('深度越深、同域越饱和 → 优先级越低', () => {
    const base = { url: 'https://foo.com/sdr/list', anchor: 'sdr list' };
    const parent = { classified: true, role: 'directory' } as const;
    const shallow = scoreCandidate(base, parent, { depth: 0, siteDoneCount: 0 });
    const deep = scoreCandidate(base, parent, { depth: 4, siteDoneCount: 0 });
    const saturated = scoreCandidate(base, parent, { depth: 0, siteDoneCount: 200 });
    expect(deep.priority).toBeLessThan(shallow.priority);
    expect(saturated.priority).toBeLessThan(shallow.priority);
  });

  it('传入 semantic 覆盖词面相关度', () => {
    const c = { url: 'https://foo.com/unrelated', anchor: 'nothing' };
    const p = { classified: true, role: 'article' } as const;
    const low = scoreCandidate(c, p, { depth: 0, siteDoneCount: 0, semantic: 0 });
    const high = scoreCandidate(c, p, { depth: 0, siteDoneCount: 0, semantic: 1 });
    expect(high.priority).toBeGreaterThan(low.priority);
    expect(high.semantic).toBe(1);
  });
});
