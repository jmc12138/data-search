import { describe, it, expect } from 'vitest';
import {
  normalizeUrl,
  canonicalizeEntity,
  isPublicEndpoint,
  normalizeEndpoint,
} from '../src/normalize.js';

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

describe('canonicalizeEntity', () => {
  it('别名归并 kiwi sdr / KiwiSDR → kiwisdr', () => {
    expect(canonicalizeEntity('Kiwi SDR').canonical).toBe('kiwisdr');
    expect(canonicalizeEntity('KiwiSDR').canonical).toBe('kiwisdr');
  });
  it('rtl-sdr → rtlsdr', () => {
    expect(canonicalizeEntity('RTL-SDR').canonical).toBe('rtlsdr');
  });
  it('sdr# → sdrsharp', () => {
    expect(canonicalizeEntity('SDR#').canonical).toBe('sdrsharp');
  });
});

describe('isPublicEndpoint', () => {
  it('私网/回环过滤', () => {
    expect(isPublicEndpoint('192.168.1.1:80')).toBe(false);
    expect(isPublicEndpoint('10.0.0.1:80')).toBe(false);
    expect(isPublicEndpoint('127.0.0.1:80')).toBe(false);
    expect(isPublicEndpoint('172.16.0.1:80')).toBe(false);
  });
  it('文档保留段过滤', () => {
    expect(isPublicEndpoint('203.0.113.1:80')).toBe(false);
    expect(isPublicEndpoint('198.51.100.1:80')).toBe(false);
  });
  it('公网 IP:port 通过', () => {
    expect(isPublicEndpoint('1.2.3.4:8073')).toBe(true);
  });
  it('非法端口拒绝', () => {
    expect(isPublicEndpoint('1.2.3.4:99999')).toBe(false);
    expect(isPublicEndpoint('1.2.3.4:0')).toBe(false);
  });
  it('IP 段非法拒绝', () => {
    expect(isPublicEndpoint('1.2.3.999:80')).toBe(false);
  });
  it('http(s) URL 通过、ftp 拒绝', () => {
    expect(isPublicEndpoint('https://example.com/')).toBe(true);
    expect(isPublicEndpoint('ftp://example.com/')).toBe(false);
  });
});

describe('normalizeEndpoint', () => {
  it('IP:port 前导零归一', () => {
    expect(normalizeEndpoint('1.2.3.4:0080')).toBe('1.2.3.4:80');
  });
  it('URL 去 www/路径/协议', () => {
    expect(normalizeEndpoint('https://www.example.com/path')).toBe('example.com');
  });
});
