import { describe, it, expect } from 'vitest';
import {
  composeText,
  splitUnits,
  isCjk,
  charBudgetFor,
  packChunks,
  makeFallbackChunker,
  parseList,
  buildSchema,
  mulberry32,
  seededShuffle,
  stratifiedSplit,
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
    keep: 'keep',
    qwl_layers: ['器'],
    role: 'vendor',
    seed_value: 'entity',
    signal_domains: ['SDR-HF/VHF无线电'],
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

describe('parseList', () => {
  it('合法 JSON 数组返回 string[]', () => {
    expect(parseList('["器","网"]')).toEqual(['器', '网']);
  });
  it('过滤掉非字符串元素', () => {
    expect(parseList('["器", 1, true, null, "网"]')).toEqual(['器', '网']);
  });
  it('空串/null/undefined → []', () => {
    expect(parseList(null)).toEqual([]);
    expect(parseList(undefined)).toEqual([]);
    expect(parseList('')).toEqual([]);
  });
  it('JSON 解析失败 → []', () => {
    expect(parseList('not-json')).toEqual([]);
  });
  it('解析出非数组（对象/数字）→ []', () => {
    expect(parseList('{"a":1}')).toEqual([]);
    expect(parseList('123')).toEqual([]);
  });
});

describe('buildSchema', () => {
  const rows: FTRow[] = [
    mkRow({ keep: 'keep', qwl_layers: ['器', '网'], role: 'vendor', seed_value: 'entity', signal_domains: ['SDR-HF/VHF无线电'] }),
    mkRow({ keep: 'drop_lowinfo', qwl_layers: ['器'], role: null, seed_value: 'dead_end', signal_domains: [] }),
    mkRow({ keep: 'borderline', qwl_layers: ['云', '链'], role: 'academic', seed_value: 'hub', signal_domains: ['声波/声学', 'SDR-HF/VHF无线电'] }),
  ];
  const meta: ChunkMeta = { mode: 'bge-m3', budget: 8190, note: '测试' };
  const s = buildSchema(rows, meta);

  it('single 维度：类目从数据来、已排序', () => {
    expect(s.labels.keep).toEqual({ type: 'single', nullable: false, classes: ['borderline', 'drop_lowinfo', 'keep'] });
    expect(s.labels.seed_value).toEqual({ type: 'single', nullable: false, classes: ['dead_end', 'entity', 'hub'] });
  });
  it('role 标记 nullable:true，null 不进类目', () => {
    expect(s.labels.role.nullable).toBe(true);
    expect(s.labels.role.classes).toEqual(['academic', 'vendor']);
  });
  it('multi 维度：去重 + 排序', () => {
    expect(s.labels.qwl_layers.type).toBe('multi');
    expect(s.labels.qwl_layers.classes).toEqual(['云', '器', '网', '链']);
    expect(s.labels.signal_domains.classes).toEqual(['SDR-HF/VHF无线电', '声波/声学']);
  });
  it('multi-hot 与 classes 对齐（id = 下标）', () => {
    const cls = s.labels.qwl_layers.classes;
    const enc = (vals: string[]) => cls.map((c) => (vals.includes(c) ? 1 : 0));
    expect(enc(['器', '网'])).toEqual([0, 1, 1, 0]);
    expect(enc([])).toEqual([0, 0, 0, 0]);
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

describe('stratifiedSplit', () => {
  function splitByKeep(rows: FTRow[], valPct: number, seed: number) {
    return stratifiedSplit(rows, (r) => r.keep, valPct, seed);
  }
  it('train/val 互斥且并集 = 原集合', () => {
    const rows = [
      ...Array.from({ length: 20 }, (_, i) => mkRow({ id: `k${i}`, keep: 'keep' })),
      ...Array.from({ length: 10 }, (_, i) => mkRow({ id: `d${i}`, keep: 'drop_lowinfo' })),
    ];
    const { train, val } = splitByKeep(rows, 10, 42);
    expect(train.length + val.length).toBe(rows.length);
    expect(new Set([...train, ...val].map((r) => r.id)).size).toBe(rows.length);
  });
  it('每组按比例切分（20 条 10% → val=2）', () => {
    const rows = Array.from({ length: 20 }, (_, i) => mkRow({ id: `k${i}`, keep: 'keep' }));
    expect(splitByKeep(rows, 10, 1).val.length).toBe(2);
  });
  it('小组保护：单元素组不进 val', () => {
    const { train, val } = splitByKeep([mkRow({ id: 'only', keep: 'borderline' })], 10, 1);
    expect(train.length).toBe(1);
    expect(val.length).toBe(0);
  });
  it('两层各自的 val 占比符合预期', () => {
    const rows = [
      ...Array.from({ length: 30 }, (_, i) => mkRow({ id: `k${i}`, keep: 'keep' })),
      ...Array.from({ length: 10 }, (_, i) => mkRow({ id: `d${i}`, keep: 'drop_lowinfo' })),
    ];
    const { val } = splitByKeep(rows, 10, 42);
    expect(val.filter((r) => r.keep === 'keep').length).toBe(3);
    expect(val.filter((r) => r.keep === 'drop_lowinfo').length).toBe(1);
  });
  it('同 seed 确定性', () => {
    const rows = Array.from({ length: 50 }, (_, i) => mkRow({ id: `${i}`, keep: 'keep' }));
    expect(splitByKeep(rows, 10, 42).val.map((r) => r.id)).toEqual(splitByKeep(rows, 10, 42).val.map((r) => r.id));
  });
  it('不同 seed 选出的 val 集合通常不同', () => {
    const rows = Array.from({ length: 50 }, (_, i) => mkRow({ id: `${i}`, keep: 'keep' }));
    expect(splitByKeep(rows, 10, 1).val.map((r) => r.id)).not.toEqual(splitByKeep(rows, 10, 2).val.map((r) => r.id));
  });
  it('valRatio=0 → val 为空', () => {
    const rows = Array.from({ length: 10 }, (_, i) => mkRow({ id: `${i}`, keep: 'keep' }));
    expect(splitByKeep(rows, 0, 1).val).toEqual([]);
  });
});
