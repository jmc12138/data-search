import { describe, it, expect } from 'vitest';
import { normalizeUrl } from '../src/normalize.js';

describe('normalizeUrl', () => {
  it('去 www', () => {
    expect(normalizeUrl('https://www.example.com/a')).toBe('https://example.com/a');
  });
  it('去 tracking 参数、保留业务参数', () => {
    expect(normalizeUrl('https://example.com/a?utm_source=x&id=1')).toBe('https://example.com/a?id=1');
  });
  it('query 排序（保证去重 key 稳定）', () => {
    expect(normalizeUrl('https://example.com/?b=2&a=1')).toBe('https://example.com/?a=1&b=2');
  });
  it('去尾斜杠（保留根 /）', () => {
    expect(normalizeUrl('https://example.com/a/')).toBe('https://example.com/a');
    expect(normalizeUrl('https://example.com/')).toBe('https://example.com/');
  });
  it('去 fragment', () => {
    expect(normalizeUrl('https://example.com/a#sec')).toBe('https://example.com/a');
  });
  it('非法 URL 原样返回', () => {
    expect(normalizeUrl('not a url')).toBe('not a url');
  });
});
