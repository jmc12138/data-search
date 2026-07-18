import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('undici', () => ({
  fetch: vi.fn(),
  Agent: class {},
  EnvHttpProxyAgent: class {},
  setGlobalDispatcher: vi.fn(),
}));

import { fetch as undiciFetch } from 'undici';
import { completeDeepseek, completeDeepseekWebSearch, WEB_SEARCH_TOOL } from '../src/llm/transport.js';

const fetchMock = vi.mocked(undiciFetch);

function res(status: number, body: unknown): { status: number; ok: boolean; text: () => Promise<string>; json: () => Promise<unknown> } {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => textBody,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  };
}

const okBody = {
  content: [
    { type: 'server_tool_use', id: 'x', name: 'web_search' },
    { type: 'web_search_tool_result', content: [] },
    { type: 'text', text: 'Hello ' },
    { type: 'text', text: 'World' },
  ],
  usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 3 },
};

beforeEach(() => {
  fetchMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('completeDeepseekWebSearch', () => {
  it('payload 带 web_search_20250305 工具，只拼接 text block，usage 正确映射', async () => {
    fetchMock.mockResolvedValueOnce(res(200, okBody) as never);
    const out = await completeDeepseekWebSearch('m', 'sys', [{ role: 'user', content: 'q' }], 100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload.tools).toEqual([WEB_SEARCH_TOOL]);
    expect(payload.max_tokens).toBe(100);
    expect(out.text).toBe('Hello World'); // server_tool_use / tool_result 块被过滤
    expect(out.usage).toEqual({ prompt_tokens: 11, completion_tokens: 22, prompt_cache_hit_tokens: 3 });
  });

  it('completeDeepseek（不联网）payload 不带 tools', async () => {
    fetchMock.mockResolvedValueOnce(res(200, okBody) as never);
    await completeDeepseek('m', 'sys', [{ role: 'user', content: 'q' }], 100);
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload.tools).toBeUndefined();
  });

  it('429 且命中 7 天使用上限（1310）直接放弃，不重试', async () => {
    fetchMock.mockResolvedValue(res(429, '{"error":{"code":"1310","message":"7 天使用上限"}}') as never);
    await expect(completeDeepseekWebSearch('m', 's', [{ role: 'user', content: 'q' }], 10)).rejects.toThrow('429');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('普通 429 会退避重试，之后成功', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(res(429, 'rate limited') as never).mockResolvedValueOnce(res(200, okBody) as never);
    const p = completeDeepseekWebSearch('m', 's', [{ role: 'user', content: 'q' }], 10);
    await vi.advanceTimersByTimeAsync(70_000); // 越过首次退避（2s 起步带抖动）
    const out = await p;
    expect(out.text).toBe('Hello World');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('4xx 非限速错误直接放弃，不重试', async () => {
    fetchMock.mockResolvedValue(res(400, 'bad request') as never);
    await expect(completeDeepseekWebSearch('m', 's', [{ role: 'user', content: 'q' }], 10)).rejects.toThrow('400');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
