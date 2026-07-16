import { describe, it, expect } from 'vitest';
import { runWatchLoop, sleep } from '../src/worker-loop.js';
import { parseUnitFloat, ArgError } from '../src/args.js';

describe('runWatchLoop', () => {
  it('non-watch runs runOnce exactly once', async () => {
    let calls = 0;
    await runWatchLoop({ watch: false, intervalMs: 1, runOnce: () => { calls++; return 0; }, hasWork: () => true });
    expect(calls).toBe(1);
  });

  it('watch keeps running while there is work, then sleeps once no work (loop is broken via throw)', async () => {
    let calls = 0;
    const promise = runWatchLoop({
      watch: true,
      intervalMs: 0,
      runOnce: async () => {
        calls++;
        if (calls >= 3) throw new Error('stop'); // 打断无限循环用于断言
        return 1; // 有活 → 立刻续跑
      },
      hasWork: (n) => n > 0,
    });
    await expect(promise).rejects.toThrow('stop');
    expect(calls).toBe(3);
  });

  it('sleep resolves after the given delay', async () => {
    const t0 = Date.now();
    await sleep(15);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(10);
  });
});

describe('parseUnitFloat', () => {
  it('accepts values in [0,1]', () => {
    expect(parseUnitFloat('0', '--t')).toBe(0);
    expect(parseUnitFloat('0.42', '--t')).toBe(0.42);
    expect(parseUnitFloat('1', '--t')).toBe(1);
  });
  it('rejects out-of-range / non-numeric / missing', () => {
    for (const bad of ['2', '-0.1', 'abc', '', undefined]) {
      expect(() => parseUnitFloat(bad, '--t')).toThrow(ArgError);
    }
  });
});
