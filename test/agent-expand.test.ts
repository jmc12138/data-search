import { describe, it, expect } from 'vitest';
import { extractKeywords } from '../src/agent-expand.js';

describe('extractKeywords', () => {
  it('structured output 主路径 + 去重', () => {
    const kws = extractKeywords({ keywords: ['a', 'b', 'a'] }, '');
    expect(kws).toEqual(['a', 'b']);
  });

  it('trim + 去空字符串', () => {
    const kws = extractKeywords({ keywords: ['  a  ', '', 'b'] }, '');
    expect(kws).toEqual(['a', 'b']);
  });

  it('过滤非字符串元素', () => {
    const kws = extractKeywords({ keywords: ['a', 123, null, 'b'] as unknown as string[] }, '');
    expect(kws).toEqual(['a', 'b']);
  });

  it('大小写去重保序', () => {
    const kws = extractKeywords({ keywords: ['OpenWebRX', 'openwebrx', 'KiwiSDR'] }, '');
    expect(kws).toEqual(['OpenWebRX', 'KiwiSDR']);
  });

  it('structured 缺失 → 文本降级 JSON', () => {
    const kws = extractKeywords(undefined, '前缀文字 {"keywords":["x","y"]} 后缀');
    expect(kws).toEqual(['x', 'y']);
  });

  it('structured 是空数组 + 文本也无 JSON → 空', () => {
    const kws = extractKeywords({ keywords: [] }, 'no json here at all');
    expect(kws).toEqual([]);
  });

  it('structured 不是对象 → 文本降级', () => {
    const kws = extractKeywords('not an object', '一些 {"keywords":["z"]} 文字');
    expect(kws).toEqual(['z']);
  });
});
