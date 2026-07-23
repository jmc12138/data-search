import type { Browser, BrowserContext } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserPool } from '../../src/infrastructure/web/browser-pool.js';

const pools: BrowserPool[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

function fakeBrowser() {
  let contextCount = 0;
  let closeCount = 0;
  const browser = {
    async newContext() {
      contextCount++;
      let closed = false;
      return {
        async close() {
          if (!closed) {
            closed = true;
            contextCount--;
          }
        },
      } as unknown as BrowserContext;
    },
    async close() {
      closeCount++;
    },
  } as unknown as Browser;
  return {
    browser,
    contextCount: () => contextCount,
    closeCount: () => closeCount,
  };
}

describe('BrowserPool', () => {
  it('限制 context 并发，释放 lease 会关闭 context 并唤醒队列', async () => {
    const fake = fakeBrowser();
    const pool = new BrowserPool({
      maxContexts: 1,
      maxQueue: 1,
      browserFactory: async () => fake.browser,
    });
    pools.push(pool);

    const first = await pool.acquire();
    const waiting = pool.acquire();
    await Promise.resolve();
    expect(pool.stats()).toMatchObject({ active: 1, queued: 1, opening: 0 });
    expect(fake.contextCount()).toBe(1);
    await expect(pool.acquire()).rejects.toMatchObject({
      code: 'BROWSER_POOL_QUEUE_FULL',
      retryable: true,
    });

    await first.release();
    const second = await waiting;
    expect(pool.stats()).toMatchObject({ active: 1, queued: 0 });
    expect(fake.contextCount()).toBe(1);

    await second.release();
    expect(pool.stats().active).toBe(0);
    expect(fake.contextCount()).toBe(0);
  });

  it('队列等待支持 abort，close 会拒绝新请求并关闭 browser', async () => {
    const fake = fakeBrowser();
    const pool = new BrowserPool({
      maxContexts: 1,
      maxQueue: 1,
      browserFactory: async () => fake.browser,
    });
    pools.push(pool);
    const first = await pool.acquire();
    const controller = new AbortController();
    const waiting = pool.acquire(controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'BROWSER_POOL_ACQUIRE_ABORTED' });

    await first.release();
    await pool.close();
    expect(fake.closeCount()).toBe(1);
    await expect(pool.acquire()).rejects.toMatchObject({ code: 'BROWSER_POOL_CLOSED' });
  });

  it('close 会等待仍在启动的 browser 完成退出', async () => {
    const fake = fakeBrowser();
    let finishLaunch: ((browser: Browser) => void) | undefined;
    const pool = new BrowserPool({
      maxContexts: 1,
      maxQueue: 0,
      browserFactory: () => new Promise<Browser>((resolve) => {
        finishLaunch = resolve;
      }),
    });
    pools.push(pool);
    const acquiring = pool.acquire();
    await Promise.resolve();
    const closing = pool.close();

    finishLaunch?.(fake.browser);

    await expect(acquiring).rejects.toMatchObject({ code: 'BROWSER_POOL_CLOSED' });
    await closing;
    expect(fake.closeCount()).toBe(1);
  });
});
