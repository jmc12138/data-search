import { describe, it, expect } from 'vitest';
import { buildVecIndex, searchVecIndex, planVecReindex, docHash, type VecMeta, type SearchDoc } from '../src/search/store.js';

function row(kind: VecMeta['kind'], ref: string, vec: number[]): VecMeta & { vec: number[] } {
  return { kind, ref, title: ref, url: null, body: `body-${ref}`, vec };
}

describe('buildVecIndex', () => {
  it('铺平矩阵并预算 L2 范数', () => {
    const idx = buildVecIndex([row('software', 'a', [3, 4]), row('protocol', 'b', [1, 0])]);
    expect(idx.n).toBe(2);
    expect(idx.dim).toBe(2);
    expect(Array.from(idx.mat)).toEqual([3, 4, 1, 0]);
    expect(idx.norms[0]).toBeCloseTo(5); // sqrt(9+16)
    expect(idx.norms[1]).toBeCloseTo(1);
  });

  it('空输入不崩', () => {
    const idx = buildVecIndex([]);
    expect(idx.n).toBe(0);
    expect(idx.mat.length).toBe(0);
  });
});

describe('searchVecIndex', () => {
  const idx = buildVecIndex([
    row('software', 'a', [1, 0]),
    row('protocol', 'b', [0, 1]),
    row('software', 'c', [0.9, 0.1]),
  ]);

  it('按余弦相似度降序返回，最相近在前', () => {
    const hits = searchVecIndex(idx, [1, 0], 'all', 10);
    expect(hits.map((h) => h.ref)).toEqual(['a', 'c', 'b']);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    // 余弦映射到 [0,1]
    expect(hits[0].score).toBeCloseTo(1);
    expect(hits[2].score).toBeCloseTo(0.5); // 正交 → (0+1)/2
  });

  it('kind 过滤只返回该类', () => {
    const hits = searchVecIndex(idx, [1, 0], 'protocol', 10);
    expect(hits.map((h) => h.ref)).toEqual(['b']);
  });

  it('limit 截断', () => {
    expect(searchVecIndex(idx, [1, 0], 'all', 1).map((h) => h.ref)).toEqual(['a']);
  });

  it('零查询向量返回空', () => {
    expect(searchVecIndex(idx, [0, 0], 'all', 10)).toEqual([]);
  });

  it('零范数文档被跳过', () => {
    const z = buildVecIndex([row('software', 'a', [1, 0]), row('software', 'zero', [0, 0])]);
    const hits = searchVecIndex(z, [1, 0], 'all', 10);
    expect(hits.map((h) => h.ref)).toEqual(['a']);
  });

  it('body 截断到 300 字', () => {
    const long = buildVecIndex([{ kind: 'page', ref: 'p', title: 't', url: null, body: 'x'.repeat(500), vec: [1, 0] }]);
    expect(searchVecIndex(long, [1, 0], 'all', 10)[0].body.length).toBe(300);
  });
});

function doc(kind: SearchDoc['kind'], ref: string, body: string): SearchDoc {
  return { kind, ref, title: ref, body, url: null };
}

describe('planVecReindex（增量索引计划）', () => {
  it('内容未变的条目不重嵌', () => {
    const d = doc('software', 'a', 'hello');
    const plan = planVecReindex([{ id: 1, kind: 'software', ref: 'a', hash: docHash(d) }], [d]);
    expect(plan.toEmbed).toEqual([]);
    expect(plan.toDelete).toEqual([]);
    expect(plan.total).toBe(1);
  });

  it('内容变更的条目重嵌并复用原行 id', () => {
    const d = doc('software', 'a', 'changed');
    const plan = planVecReindex([{ id: 7, kind: 'software', ref: 'a', hash: 'stale' }], [d]);
    expect(plan.toEmbed).toHaveLength(1);
    expect(plan.toEmbed[0].oldId).toBe(7);
    expect(plan.toEmbed[0].hash).toBe(docHash(d));
  });

  it('新增条目插入（oldId 为 null），消失条目删除', () => {
    const d = doc('protocol', 'new', 'x');
    const plan = planVecReindex([{ id: 3, kind: 'software', ref: 'gone', hash: 'h' }], [d]);
    expect(plan.toEmbed[0].oldId).toBeNull();
    expect(plan.toDelete).toEqual([3]);
  });

  it('legacy 行（hash 为 null）视为变更重嵌一次', () => {
    const d = doc('software', 'a', 'hello');
    const plan = planVecReindex([{ id: 1, kind: 'software', ref: 'a', hash: null }], [d]);
    expect(plan.toEmbed).toHaveLength(1);
    expect(plan.toEmbed[0].oldId).toBe(1);
  });

  it('库中同 key 重复行只保留最后一条，其余删除', () => {
    const d = doc('software', 'a', 'hello');
    const h = docHash(d);
    const plan = planVecReindex(
      [
        { id: 1, kind: 'software', ref: 'a', hash: h },
        { id: 2, kind: 'software', ref: 'a', hash: h },
      ],
      [d],
    );
    expect(plan.toDelete).toEqual([1]);
    expect(plan.toEmbed).toEqual([]);
  });
});
