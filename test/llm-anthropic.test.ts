import { describe, expect, it } from 'vitest';
import { anthropicHeaders, anthropicMessagesUrl, sanitizeUnicode } from '../src/llm.js';

describe('Anthropic Messages provider configuration', () => {
  it('builds the messages endpoint without duplicate slashes', () => {
    expect(anthropicMessagesUrl('https://api.deepseek.com/anthropic')).toBe(
      'https://api.deepseek.com/anthropic/v1/messages',
    );
    expect(anthropicMessagesUrl('https://open.bigmodel.cn/api/anthropic/')).toBe(
      'https://open.bigmodel.cn/api/anthropic/v1/messages',
    );
  });

  it('uses the Anthropic x-api-key header instead of Bearer auth', () => {
    const headers = anthropicHeaders('secret');
    expect(headers['x-api-key']).toBe('secret');
    expect(headers.Authorization).toBeUndefined();
    expect(headers['anthropic-version']).toBe('2023-06-01');
  });

  it('replaces unpaired UTF-16 surrogates before JSON transport', () => {
    expect(sanitizeUnicode(`a\ud83cb`)).toBe('a\ufffdb');
    expect(sanitizeUnicode('a😀b')).toBe('a😀b');
  });
});
