import { describe, it, expect } from 'vitest';
import { runConcurrent } from '../src/llm.js';

describe('runConcurrent - concurrency 参数 (A1)', () => {
  it('传入 concurrency 时，最大并行数不超过该值', async () => {
    let active = 0;
    let maxActive = 0;
    const makeTask = () => async (): Promise<number> => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return active;
    };
    const tasks = Array.from({ length: 10 }, makeTask);
    const res = await runConcurrent(tasks, 2);
    expect(res).toHaveLength(10);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it('concurrency=1 串行执行（maxActive 恒为 1）', async () => {
    let active = 0;
    let maxActive = 0;
    const tasks = Array.from({ length: 5 }, () => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return 1;
    });
    await runConcurrent(tasks, 1);
    expect(maxActive).toBe(1);
  });

  it('不传 concurrency 时也正常完成全部任务并保序', async () => {
    const tasks = Array.from({ length: 6 }, (_, i) => async () => i * 2);
    const res = await runConcurrent(tasks);
    expect(res).toEqual([0, 2, 4, 6, 8, 10]);
  });
});
