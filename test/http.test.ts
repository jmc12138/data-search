import { describe, it, expect } from 'vitest';
import { decodeBody } from '../src/fetcher/http.js';

describe('decodeBody - 字符集', () => {
  it('无 charset 默认 UTF-8', () => {
    const buf = Buffer.from('hello 世界', 'utf8');
    expect(decodeBody(buf, 'text/html')).toBe('hello 世界');
  });

  it('content-type 头声明 utf-8', () => {
    const buf = Buffer.from('café', 'utf8');
    expect(decodeBody(buf, 'text/html; charset=utf-8')).toBe('café');
  });

  it('content-type 头声明 gb2312 → 正确解码中文', () => {
    // GB2312: 你=C4E3 好=BAC3
    const buf = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
    expect(decodeBody(buf, 'text/html; charset=gb2312')).toBe('你好');
  });

  it('content-type 头声明 windows-1252', () => {
    // 0xE9 = é in windows-1252 / latin1
    const buf = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // caf + é
    expect(decodeBody(buf, 'text/html; charset=windows-1252')).toBe('café');
  });

  it('头没写 → 从 <meta charset> 嗅探', () => {
    const html = '<html><head><meta charset="gb2312"></head><body>';
    const body = Buffer.concat([Buffer.from(html, 'latin1'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3])]);
    const out = decodeBody(body, 'text/html');
    expect(out).toContain('你好');
  });

  it('头没写 → 嗅探 http-equiv content-type 里的 charset', () => {
    const html = '<meta http-equiv="Content-Type" content="text/html; charset=gb2312">';
    const body = Buffer.concat([Buffer.from(html, 'latin1'), Buffer.from([0xc4, 0xe3])]);
    expect(decodeBody(body, '')).toContain('你');
  });

  it('无法识别的编码 → 退回 UTF-8，不抛异常', () => {
    const buf = Buffer.from('plain', 'utf8');
    expect(decodeBody(buf, 'text/html; charset=x-not-a-real-charset')).toBe('plain');
  });
});
