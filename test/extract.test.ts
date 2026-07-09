import { describe, it, expect } from 'vitest';
import { extract } from '../src/fetcher/extract.js';

describe('extract - title', () => {
  it('优先 <title>', () => {
    const { title } = extract('<html><head><title>  Hello  </title></head><body><h1>H</h1></body></html>', 'https://e.com/');
    expect(title).toBe('Hello');
  });
  it('无 title 用 og:title', () => {
    const { title } = extract('<html><head><meta property="og:title" content="OG T"></head><body></body></html>', 'https://e.com/');
    expect(title).toBe('OG T');
  });
  it('无 title/og 用 h1', () => {
    const { title } = extract('<html><body><h1>Head One</h1></body></html>', 'https://e.com/');
    expect(title).toBe('Head One');
  });
  it('都没有 → 空串', () => {
    const { title } = extract('<html><body><p>x</p></body></html>', 'https://e.com/');
    expect(title).toBe('');
  });
});

describe('extract - outboundLinks', () => {
  it('相对链接按 baseUrl 解析为绝对', () => {
    const { outboundLinks } = extract('<a href="/foo">f</a>', 'https://e.com/dir/');
    expect(outboundLinks.map((l) => l.url)).toContain('https://e.com/foo');
  });
  it('跳过 #/javascript:/mailto: 与非 http(s)', () => {
    const html = '<a href="#top">a</a><a href="javascript:void(0)">b</a><a href="mailto:x@y.com">c</a><a href="ftp://f.com/x">d</a>';
    const { outboundLinks } = extract(html, 'https://e.com/');
    expect(outboundLinks).toEqual([]);
  });
  it('去重（去掉 fragment 后相同）', () => {
    const html = '<a href="https://e.com/p#a">1</a><a href="https://e.com/p#b">2</a>';
    const { outboundLinks } = extract(html, 'https://e.com/');
    expect(outboundLinks.map((l) => l.url)).toEqual(['https://e.com/p']);
  });
  it('保留 anchor 文本（截断到 200）', () => {
    const long = 'x'.repeat(300);
    const { outboundLinks } = extract(`<a href="https://e.com/p">${long}</a>`, 'https://e.com/');
    expect(outboundLinks[0].anchor.length).toBe(200);
  });
});

describe('extract - text', () => {
  it('短页走 cheerio 兜底并合并空白/去脚本', () => {
    const html = '<html><body><script>var x=1</script><p>hello   world</p></body></html>';
    const { text } = extract(html, 'https://e.com/');
    expect(text).toContain('hello world');
    expect(text).not.toContain('var x=1');
  });
});
