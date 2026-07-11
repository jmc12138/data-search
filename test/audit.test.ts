import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit } from '../src/audit.js';

describe('audit.startRun (B4: 不再建空 llm/ 目录)', () => {
  it('建立 run 目录 + timeline/manifest，且没有 llm/ 子目录', () => {
    const base = mkdtempSync(join(tmpdir(), 'dsaudit-'));
    const runId = audit.startRun('测试查询', 'test', base);
    const runDir = join(base, runId);

    expect(existsSync(join(runDir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(runDir, 'timeline.log'))).toBe(true);
    const subs = readdirSync(runDir);
    expect(subs).not.toContain('llm'); // B4: logLlm 已删，不再建空 llm/
    expect(subs).not.toContain('analyze.jsonl'); // 旧 logLlm 产物，不应再出现

    audit.endRun();
    rmSync(base, { recursive: true, force: true });
  });

  it('logSearch / logFetch 写入对应 JSONL 且 manifest 计数正确', () => {
    const base = mkdtempSync(join(tmpdir(), 'dsaudit2-'));
    const runId = audit.startRun('q', 'test', base);
    const runDir = join(base, runId);
    audit.logSearch({ iter: 0, query: 'kiwisdr', hitCount: 5 });
    audit.logFetch({ url: 'https://e.com', status: 'ok', links: 3 });
    audit.endRun();

    const manifest = JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8')) as {
      counts: { search: number; fetch: number };
    };
    expect(manifest.counts.search).toBe(1);
    expect(manifest.counts.fetch).toBe(1);
    expect(existsSync(join(runDir, 'search.jsonl'))).toBe(true);
    expect(existsSync(join(runDir, 'fetch.jsonl'))).toBe(true);

    rmSync(base, { recursive: true, force: true });
  });
});
