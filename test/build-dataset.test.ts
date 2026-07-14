import { describe, it, expect } from 'vitest';
import {
  composeText,
  splitUnits,
  isCjk,
  charBudgetFor,
  packChunks,
  makeFallbackChunker,
  buildSchema,
  mulberry32,
  seededShuffle,
  stratifiedSplit,
  groupedStratifiedSplit,
  CHUNK_BUDGET,
  FALLBACK_BUDGET_CJK,
  FALLBACK_BUDGET_ASCII,
  type FTRow,
  type ChunkMeta,
} from '../src/build-dataset.js';

function mkRow(over: Partial<FTRow> = {}): FTRow {
  return {
    id: 'id',
    text: 't',
    title: 't',
    domain: 'd',
    provider: 'consensus',
    is_asset: true,
    asset_type: 'software',
    is_discovery: false,
    discovery_type: null,
    role: 'code_repo',
    entity_name: 'Example',
    token_len: 1,
    char_len: 1,
    overflow: false,
    chunks: ['t'],
    n_chunks: 1,
    ...over,
  };
}

describe('composeText', () => {
  it('拼 title + body', () => {
    expect(composeText('标题', '正文')).toBe('标题\n正文');
  });
  it('空/空白/null title → 只取 body', () => {
    expect(composeText('', '正文')).toBe('正文');
    expect(composeText('   ', '正文')).toBe('正文');
    expect(composeText(null, '正文')).toBe('正文');
  });
  it('不截断（全文保留）', () => {
    const body = 'x'.repeat(50000);
    expect(composeText('T', body)).toBe('T\n' + body);
  });
});

describe('splitUnits', () => {
  it('join 精确还原原文（核心不变式）', () => {
    const cases = [
      'Hello. World! Foo bar baz.',
      '第一句。第二句！第三句？',
      'A\nB\nC',
      '混合 Mixed 世界。 Hello again. 结束。',
      'v1.2 and 3.14 are numbers. Next.',
      '',
      '   ',
      'No sentence ender here just running text',
    ];
    for (const t of cases) {
      expect(splitUnits(t).join(''), `还原失败: ${JSON.stringify(t)}`).toBe(t);
    }
  });
  it('中文句末标点切分', () => {
    expect(splitUnits('第一句。第二句！第三句？')).toEqual(['第一句。', '第二句！', '第三句？']);
  });
  it('ASCII 句末标点后接空白才切', () => {
    expect(splitUnits('Hello. World')).toEqual(['Hello.', ' World']);
  });
  it('不切小数点 / 版本号（3.14 / v1.2）', () => {
    expect(splitUnits('v1.2 and 3.14')).toEqual(['v1.2 and 3.14']);
  });
  it('换行处切分', () => {
    expect(splitUnits('A\nB\nC')).toEqual(['A\n', 'B\n', 'C']);
  });
  it('空串 → []', () => {
    expect(splitUnits('')).toEqual([]);
  });
});

describe('isCjk / charBudgetFor', () => {
  it('中文/全角 → true，ASCII → false', () => {
    expect(isCjk('中')).toBe(true);
    expect(isCjk('。')).toBe(true);
    expect(isCjk('a')).toBe(false);
    expect(isCjk(' ')).toBe(false);
  });
  it('CJK 占比高 → CJK 预算', () => {
    expect(charBudgetFor('你好世界测试')).toBe(FALLBACK_BUDGET_CJK);
  });
  it('ASCII → ASCII 预算', () => {
    expect(charBudgetFor('hello world foo bar')).toBe(FALLBACK_BUDGET_ASCII);
  });
});

describe('packChunks', () => {
  // 用字符长度作 lengths，确定性验证贪心打包与硬切
  const splitOver12 = (s: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < s.length; i += 12) out.push(s.slice(i, i + 12));
    return out;
  };
  const lensOf = (units: string[]) => units.map((u) => u.length);

  it('全部能装下 → 单块', () => {
    const units = ['ab', 'cd'];
    const { chunks, hardSplit } = packChunks(units, lensOf(units), 100, splitOver12);
    expect(chunks).toEqual(['abcd']);
    expect(hardSplit).toBe(false);
  });
  it('超预算即封块开新块（不硬切）', () => {
    const units = ['Hello.', ' World!', ' Foo'];
    const { chunks, hardSplit } = packChunks(units, lensOf(units), 9, splitOver12);
    expect(chunks).toEqual(['Hello.', ' World!', ' Foo']);
    expect(hardSplit).toBe(false);
  });
  it('单个 unit 超预算 → 硬切，最后一片留作 cur 继续累加', () => {
    const units = ['Hello.', ' World!', ' Foo bar baz.'];
    const { chunks, hardSplit } = packChunks(units, lensOf(units), 12, splitOver12);
    expect(hardSplit).toBe(true);
    expect(chunks.join('')).toBe(units.join(''));
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(12);
  });
  it('join 还原是 packChunks 的不变式', () => {
    const units = splitUnits('Hello. World! This is a longer sentence that exceeds budget. Tail.');
    const { chunks } = packChunks(units, lensOf(units), 15, splitOver12);
    expect(chunks.join('')).toBe(units.join(''));
  });
  it('空输入 → 无块', () => {
    expect(packChunks([], [], 10, splitOver12).chunks).toEqual([]);
  });
});

describe('makeFallbackChunker', () => {
  const ch = makeFallbackChunker();
  it('模式与 tokenLen', () => {
    expect(ch.mode).toBe('char-fallback');
    expect(ch.chunk('任意').tokenLen).toBeNull();
  });
  it('短文 → 单块且 overflow=false（由 main 判定，这里验 chunks.length===1）', () => {
    const { chunks } = ch.chunk('短正文');
    expect(chunks).toEqual(['短正文']);
  });
  it('长中文 → 多块，每块 ≤ CJK 字符预算，join 精确还原', () => {
    const text = '句子。'.repeat(3000); // 9000 字符，超过 CJK 预算 6000
    const { chunks } = ch.chunk(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(FALLBACK_BUDGET_CJK);
    expect(chunks.join('')).toBe(text);
  });
  it('长英文 → 多块，每块 ≤ ASCII 字符预算', () => {
    const text = 'word '.repeat(10000); // 50000 字符
    const { chunks } = ch.chunk(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(FALLBACK_BUDGET_ASCII);
    expect(chunks.join('')).toBe(text);
  });
  it('CHUNK_BUDGET 为 8000（留 ~192 余量到 8192）', () => {
    expect(CHUNK_BUDGET).toBe(8000);
  });
});

describe('buildSchema', () => {
  const rows: FTRow[] = [
    mkRow(),
    mkRow({ is_asset: false, asset_type: null, is_discovery: true, discovery_type: 'directory', role: 'directory', entity_name: null }),
  ];
  const meta: ChunkMeta = { mode: 'bge-m3', budget: 8190, note: '测试' };
  const s = buildSchema(rows, meta);

  it('五个维度都是稳定 single 枚举', () => {
    expect(s.labels.is_asset).toEqual({ type: 'single', nullable: false, classes: ['false', 'true'] });
    expect(s.labels.is_discovery).toEqual({ type: 'single', nullable: false, classes: ['false', 'true'] });
    expect(s.labels.asset_type.classes).toEqual(['instance', 'software']);
    expect(s.labels.discovery_type.classes).toEqual(['blog', 'directory', 'forum']);
  });
  it('asset/discovery type 与 role 标记 nullable:true', () => {
    expect(s.labels.asset_type.nullable).toBe(true);
    expect(s.labels.discovery_type.nullable).toBe(true);
    expect(s.labels.role.nullable).toBe(true);
    expect(s.labels.role.classes).toContain('online_instance');
    expect(s.labels.role.classes).toContain('other');
  });
  it('input 块记录分块字段', () => {
    expect(s.input.field).toBe('chunks');
    expect(s.input.chunk_budget_tokens).toBe(8190);
    expect(s.input.model_context_tokens).toBe(8192);
    expect(s.input.tokenization).toBe('bge-m3');
  });
  it('meta.budget 透传到 input.chunk_budget_tokens', () => {
    expect(buildSchema(rows, { mode: 'char-fallback', budget: 6000, note: 'n' }).input.chunk_budget_tokens).toBe(6000);
  });
});

describe('mulberry32 + seededShuffle', () => {
  it('同种子确定性可复现', () => {
    const a = Array.from({ length: 5 }, mulberry32(42));
    const b = Array.from({ length: 5 }, mulberry32(42));
    expect(a).toEqual(b);
  });
  it('不同种子产生不同序列', () => {
    expect(Array.from({ length: 5 }, mulberry32(1))).not.toEqual(Array.from({ length: 5 }, mulberry32(2)));
  });
  it('洗牌：元素集合不变（重排）', () => {
    const arr = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const sh = seededShuffle(arr, mulberry32(7));
    expect([...sh].sort((a, b) => a - b)).toEqual(arr);
    expect(sh).not.toEqual(arr);
  });
  it('洗牌不修改原数组', () => {
    const arr = [1, 2, 3];
    seededShuffle(arr, mulberry32(1));
    expect(arr).toEqual([1, 2, 3]);
  });
  it('洗牌确定性', () => {
    const r1 = seededShuffle([10, 20, 30, 40], mulberry32(99));
    const r2 = seededShuffle([10, 20, 30, 40], mulberry32(99));
    expect(r1).toEqual(r2);
  });
});

describe('groupedStratifiedSplit', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: i,
    domain: `d${Math.floor(i / 3)}`,
    label: i % 2 ? 'a' : 'b',
  }));

  it('keeps every domain entirely in train or val', () => {
    const split = groupedStratifiedSplit(rows, (r) => r.domain, (r) => r.label, 20, 42);
    const trainDomains = new Set(split.train.map((r) => r.domain));
    const valDomains = new Set(split.val.map((r) => r.domain));
    expect([...trainDomains].filter((domain) => valDomains.has(domain))).toEqual([]);
    expect(split.train.length + split.val.length).toBe(rows.length);
    expect(split.val.length).toBeGreaterThan(0);
  });

  it('is deterministic for the same seed', () => {
    const a = groupedStratifiedSplit(rows, (r) => r.domain, (r) => r.label, 20, 7);
    const b = groupedStratifiedSplit(rows, (r) => r.domain, (r) => r.label, 20, 7);
    expect(a.val.map((r) => r.id)).toEqual(b.val.map((r) => r.id));
  });
});

describe('stratifiedSplit', () => {
  function splitByAsset(rows: FTRow[], valPct: number, seed: number) {
    return stratifiedSplit(rows, (r) => String(r.is_asset), valPct, seed);
  }
  it('train/val 互斥且并集 = 原集合', () => {
    const rows = [
      ...Array.from({ length: 20 }, (_, i) => mkRow({ id: `a${i}`, is_asset: true })),
      ...Array.from({ length: 10 }, (_, i) => mkRow({ id: `n${i}`, is_asset: false, asset_type: null })),
    ];
    const { train, val } = splitByAsset(rows, 10, 42);
    expect(train.length + val.length).toBe(rows.length);
    expect(new Set([...train, ...val].map((r) => r.id)).size).toBe(rows.length);
  });
  it('每组按比例切分（20 条 10% → val=2）', () => {
    const rows = Array.from({ length: 20 }, (_, i) => mkRow({ id: `a${i}`, is_asset: true }));
    expect(splitByAsset(rows, 10, 1).val.length).toBe(2);
  });
  it('小组保护：单元素组不进 val', () => {
    const { train, val } = splitByAsset([mkRow({ id: 'only' })], 10, 1);
    expect(train.length).toBe(1);
    expect(val.length).toBe(0);
  });
  it('两层各自的 val 占比符合预期', () => {
    const rows = [
      ...Array.from({ length: 30 }, (_, i) => mkRow({ id: `a${i}`, is_asset: true })),
      ...Array.from({ length: 10 }, (_, i) => mkRow({ id: `n${i}`, is_asset: false, asset_type: null })),
    ];
    const { val } = splitByAsset(rows, 10, 42);
    expect(val.filter((r) => r.is_asset).length).toBe(3);
    expect(val.filter((r) => !r.is_asset).length).toBe(1);
  });
  it('同 seed 确定性', () => {
    const rows = Array.from({ length: 50 }, (_, i) => mkRow({ id: `${i}` }));
    expect(splitByAsset(rows, 10, 42).val.map((r) => r.id)).toEqual(splitByAsset(rows, 10, 42).val.map((r) => r.id));
  });
  it('不同 seed 选出的 val 集合通常不同', () => {
    const rows = Array.from({ length: 50 }, (_, i) => mkRow({ id: `${i}` }));
    expect(splitByAsset(rows, 10, 1).val.map((r) => r.id)).not.toEqual(splitByAsset(rows, 10, 2).val.map((r) => r.id));
  });
  it('valRatio=0 → val 为空', () => {
    const rows = Array.from({ length: 10 }, (_, i) => mkRow({ id: `${i}` }));
    expect(splitByAsset(rows, 0, 1).val).toEqual([]);
  });
});
