import { describe, expect, it } from 'vitest';
import {
  createReplayFetch,
  loadReplayFixtures,
  requestSignature,
  scanFixtureSecrets,
} from '../tools/parity/replay.js';

const providers = ['http', 'llm', 'search', 'github', 'qwen'] as const;
const scenarios = ['success', 'rate-limit', 'server-error', 'timeout', 'malformed-json'] as const;

describe('脱敏 provider replay', () => {
  const fixtures = loadReplayFixtures();

  it('覆盖每个 provider 的五种固定场景且没有凭证', () => {
    for (const provider of providers) {
      for (const scenario of scenarios) {
        expect(
          fixtures.some((item) => item.provider === provider && item.scenario === scenario),
          `${provider}/${scenario}`,
        ).toBe(true);
      }
    }
    expect(fixtures).toHaveLength(providers.length * scenarios.length);
    expect(scanFixtureSecrets(fixtures)).toEqual([]);
  });

  it('请求签名删除敏感 query/body 并稳定排序', async () => {
    const first = await requestSignature(
      'POST',
      'https://search-provider.test/query?token=first&b=2&a=1',
      JSON.stringify({ z: 3, api_key: 'first', nested: { authorization: 'Bearer first', a: 1 } }),
    );
    const second = await requestSignature(
      'post',
      'https://search-provider.test/query?a=1&b=2&token=second',
      JSON.stringify({ nested: { a: 1, authorization: 'Bearer second' }, api_key: 'second', z: 3 }),
    );

    expect(second).toEqual(first);
    expect(first.url).toBe('https://search-provider.test/query?a=1&b=2');
  });

  it('只回放命中的合成响应且不回退真实网络', async () => {
    const replayFetch = createReplayFetch(fixtures);
    const fixture = fixtures.find((item) => item.id === 'search.success');
    expect(fixture).toBeDefined();

    const response = await replayFetch(fixture!.request.url, { method: fixture!.request.method });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ provider: 'search', ok: true });

    await expect(replayFetch('https://unmatched-provider.test/nope')).rejects.toThrow(
      '没有 replay fixture',
    );
  });

  it('timeout 场景可由 AbortSignal 立即取消', async () => {
    const replayFetch = createReplayFetch(fixtures);
    const fixture = fixtures.find((item) => item.id === 'llm.timeout');
    expect(fixture).toBeDefined();
    const controller = new AbortController();
    const pending = replayFetch(fixture!.request.url, {
      method: fixture!.request.method,
      signal: controller.signal,
    });

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('malformed-json 保持原始坏响应供 adapter 校验失败', async () => {
    const replayFetch = createReplayFetch(fixtures);
    const fixture = fixtures.find((item) => item.id === 'qwen.malformed-json');
    expect(fixture).toBeDefined();
    const response = await replayFetch(fixture!.request.url, { method: fixture!.request.method });

    expect(response.status).toBe(200);
    await expect(response.json()).rejects.toThrow();
  });

  it('扫描器能定位敏感 key、token 和私网 IP', () => {
    const findings = scanFixtureSecrets({
      authorization: 'Bearer synthetic-secret-value',
      endpoint: 'http://192.168.1.20/private',
      note: 'sk-synthetic012345678901234567890',
    });

    expect(findings.map((item) => item.reason)).toEqual(
      expect.arrayContaining(['敏感字段名', 'Bearer token', '私网 IP', '疑似 API key']),
    );
  });
});
