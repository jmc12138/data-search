import { describe, expect, it } from 'vitest';
import { parseUrlsText } from '../src/url-input.js';

describe('urls.txt parser', () => {
  it('supports rank-tab-url-title and url-only formats', () => {
    expect(parseUrlsText([
      '# rank\\turl\\ttitle',
      '1\thttps://example.com/a\tExample',
      'https://example.org/path',
    ].join('\n'))).toEqual(['https://example.com/a', 'https://example.org/path']);
  });

  it('skips comments, blank lines and invalid URLs', () => {
    expect(parseUrlsText('\n# x\nnot-a-url\nftp://example.com\nhttps://valid.test\n')).toEqual(['https://valid.test']);
  });

  it('deduplicates normalized URLs', () => {
    expect(parseUrlsText('https://Example.com/a#one\n2\thttps://example.com/a#two\tdup\n')).toEqual(['https://Example.com/a#one']);
  });
});
