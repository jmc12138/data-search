import { describe, it, expect } from 'vitest';
import { parseNonNegInt, parseRequiredString, ArgError } from '../src/args.js';

describe('parseNonNegInt', () => {
  it('合法非负整数', () => {
    expect(parseNonNegInt('0', '--x')).toBe(0);
    expect(parseNonNegInt('5', '--x')).toBe(5);
    expect(parseNonNegInt('100', '--x')).toBe(100);
    expect(parseNonNegInt('  7  ', '--x')).toBe(7); // 去首尾空白
  });

  it('拒绝负数/小数/科学计数/非数字/空白', () => {
    for (const bad of ['-1', '5.5', '1e3', 'abc', '', '   ', '5a', '#3', '+3', '0x10']) {
      expect(() => parseNonNegInt(bad, '--x'), `input=${JSON.stringify(bad)}`).toThrow(ArgError);
    }
  });

  it('undefined / null / 非字符串 → ArgError（对应 flag 在行尾无值）', () => {
    for (const bad of [undefined, null, {}, 42, true]) {
      expect(() => parseNonNegInt(bad, '--x'), `input=${String(bad)}`).toThrow(ArgError);
    }
  });

  it('错误信息含 flag 名与原值', () => {
    try {
      parseNonNegInt('abc', '--limit');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ArgError);
      expect((e as Error).message).toContain('--limit');
      expect((e as Error).message).toContain('abc');
    }
  });
});

describe('parseRequiredString', () => {
  it('非空字符串原样返回（去首尾空白）', () => {
    expect(parseRequiredString('a.db', '--db')).toBe('a.db');
    expect(parseRequiredString('  data/x.db  ', '--db')).toBe('data/x.db');
  });

  it('空/纯空白/undefined/null → ArgError（对应 --db 在行尾无值）', () => {
    for (const bad of ['', '   ', '\t', undefined, null]) {
      expect(() => parseRequiredString(bad, '--db'), `input=${JSON.stringify(bad)}`).toThrow(ArgError);
    }
  });

  it('错误信息含 flag 名', () => {
    try {
      parseRequiredString(undefined, '--db');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ArgError);
      expect((e as Error).message).toContain('--db');
    }
  });
});
