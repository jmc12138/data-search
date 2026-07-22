import { describe, expect, it } from 'vitest';
import {
  RESOURCE_CLASSES,
  type ResourceClass,
} from '../../src/application/modules.js';
import {
  BackpressureController,
  type BackpressureRule,
} from '../../src/runtime/backpressure.js';
import {
  ResourcePools,
  type ResourcePoolConfig,
} from '../../src/runtime/resource-pools.js';

function poolConfigs(
  overrides: Partial<Record<ResourceClass, Partial<ResourcePoolConfig>>> = {},
): Record<ResourceClass, ResourcePoolConfig> {
  return Object.fromEntries(
    RESOURCE_CLASSES.map((resourceClass) => [
      resourceClass,
      {
        concurrency: overrides[resourceClass]?.concurrency ?? 1,
        maxQueue: overrides[resourceClass]?.maxQueue ?? 4,
      },
    ]),
  ) as Record<ResourceClass, ResourcePoolConfig>;
}

describe('ResourcePools', () => {
  it('同一资源类遵守 FIFO 并发上限，release 可重复调用', async () => {
    const pools = new ResourcePools(poolConfigs());
    const first = await pools.acquire('network-static');
    const order: string[] = [];
    const secondPromise = pools.acquire('network-static').then((lease) => {
      order.push('second');
      return lease;
    });
    const thirdPromise = pools.acquire('network-static').then((lease) => {
      order.push('third');
      return lease;
    });
    await Promise.resolve();

    expect(pools.stats('network-static')).toEqual({
      resourceClass: 'network-static',
      concurrency: 1,
      active: 1,
      available: 0,
      queued: 2,
      maxQueue: 4,
      closed: false,
    });
    expect(order).toEqual([]);

    first.release();
    first.release();
    const second = await secondPromise;
    expect(order).toEqual(['second']);
    expect(pools.stats('network-static').active).toBe(1);
    second.release();
    const third = await thirdPromise;
    expect(order).toEqual(['second', 'third']);
    third.release();
    expect(pools.stats('network-static')).toMatchObject({ active: 0, queued: 0, available: 1 });
  });

  it('一个资源类耗尽不阻塞其他资源类', async () => {
    const pools = new ResourcePools(poolConfigs());
    const network = await pools.acquire('network-static');
    const queuedNetwork = pools.acquire('network-static');

    const browser = await pools.acquire('browser-render');
    expect(pools.stats('network-static')).toMatchObject({ active: 1, queued: 1 });
    expect(pools.stats('browser-render')).toMatchObject({ active: 1, queued: 0 });

    browser.release();
    network.release();
    (await queuedNetwork).release();
  });

  it('排队中的 acquire 可取消且不泄漏容量', async () => {
    const pools = new ResourcePools(poolConfigs());
    const active = await pools.acquire('llm-paid');
    const controller = new AbortController();
    const queued = pools.acquire('llm-paid', controller.signal);
    controller.abort();

    await expect(queued).rejects.toMatchObject({
      code: 'RESOURCE_ACQUIRE_ABORTED',
      retryable: false,
    });
    expect(pools.stats('llm-paid')).toMatchObject({ active: 1, queued: 0 });
    active.release();
    const next = await pools.acquire('llm-paid');
    next.release();
  });

  it('等待队列有界，close 拒绝新任务并清空等待者', async () => {
    const pools = new ResourcePools(
      poolConfigs({ 'search-paid': { concurrency: 1, maxQueue: 1 } }),
    );
    const active = await pools.acquire('search-paid');
    const queued = pools.acquire('search-paid');
    await expect(pools.acquire('search-paid')).rejects.toMatchObject({
      code: 'RESOURCE_POOL_QUEUE_FULL',
      retryable: true,
    });

    pools.close();
    await expect(queued).rejects.toMatchObject({ code: 'RESOURCE_POOLS_CLOSED' });
    await expect(pools.acquire('browser-render')).rejects.toMatchObject({
      code: 'RESOURCE_POOLS_CLOSED',
    });
    active.release();
    expect(pools.stats('search-paid')).toMatchObject({ active: 0, queued: 0, closed: true });
  });

  it('拒绝缺失资源类和无效容量配置', () => {
    const missing = poolConfigs();
    delete (missing as Partial<Record<ResourceClass, ResourcePoolConfig>>)['sqlite-write'];
    expect(() => new ResourcePools(missing)).toThrow(
      expect.objectContaining({ code: 'RESOURCE_POOL_CONFIG_INVALID' }),
    );
    expect(
      () =>
        new ResourcePools(
          poolConfigs({ 'sqlite-write': { concurrency: 0, maxQueue: -1 } }),
        ),
    ).toThrow(expect.objectContaining({ code: 'RESOURCE_POOL_CONFIG_INVALID' }));
  });
});

const RULES: readonly BackpressureRule[] = [
  {
    name: 'fetch-to-parse',
    upstreamTaskKinds: ['web.fetch'],
    downstreamTaskKinds: ['web.parse', 'pdf.parse'],
    highWatermark: 4,
    lowWatermark: 1,
  },
];

describe('BackpressureController', () => {
  it('达到高水位只暂停指定上游，降到低水位后恢复', () => {
    const controller = new BackpressureController(RULES);

    expect(controller.canClaim('web.fetch')).toBe(true);
    expect(controller.update({ 'web.parse': 2, 'pdf.parse': 2 })).toEqual({
      blockedTaskKinds: ['web.fetch'],
      rules: [{ name: 'fetch-to-parse', downstreamDepth: 4, paused: true }],
    });
    expect(controller.canClaim('web.fetch')).toBe(false);
    expect(controller.canClaim('web.parse')).toBe(true);
    expect(controller.blockedReasons('web.fetch')).toEqual(['fetch-to-parse']);

    controller.update({ 'web.parse': 2, 'pdf.parse': 1 });
    expect(controller.canClaim('web.fetch')).toBe(false);
    controller.update({ 'web.parse': 1, 'pdf.parse': 0 });
    expect(controller.canClaim('web.fetch')).toBe(true);
  });

  it('重叠规则任一处于暂停态都会阻止 task claim', () => {
    const controller = new BackpressureController([
      ...RULES,
      {
        name: 'paid-search-budget-buffer',
        upstreamTaskKinds: ['web.fetch', 'search.run'],
        downstreamTaskKinds: ['facts.extract'],
        highWatermark: 2,
        lowWatermark: 0,
      },
    ]);

    controller.update({ 'web.parse': 0, 'pdf.parse': 0, 'facts.extract': 2 });
    expect(controller.canClaim('web.fetch')).toBe(false);
    expect(controller.canClaim('search.run')).toBe(false);
    expect(controller.blockedReasons('web.fetch')).toEqual(['paid-search-budget-buffer']);
  });

  it('拒绝无效规则和负数队列深度', () => {
    expect(
      () =>
        new BackpressureController([
          {
            name: 'invalid',
            upstreamTaskKinds: [],
            downstreamTaskKinds: ['web.parse'],
            highWatermark: 1,
            lowWatermark: 1,
          },
        ]),
    ).toThrow(expect.objectContaining({ code: 'BACKPRESSURE_RULE_INVALID' }));
    const controller = new BackpressureController(RULES);
    expect(() => controller.update({ 'web.parse': 0 })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE_DEPTH_MISSING' }),
    );
    expect(() => controller.update({ 'web.parse': -1, 'pdf.parse': 0 })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE_DEPTH_INVALID' }),
    );
  });
});
