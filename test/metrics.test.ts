import { describe, it, expect } from 'vitest';
import {
  newMetrics,
  recordFetch,
  harvestRate,
  formatMetrics,
  compareMetrics,
} from '../src/crawl/metrics.js';

describe('crawl metrics', () => {
  it('recordFetch 累计 fetched/ok/keep 与分深度、分来源', () => {
    const m = newMetrics('focused');
    recordFetch(m, { depth: 0, source: 'seed', ok: true, keep: true, asset: true, discovery: false });
    recordFetch(m, { depth: 1, source: 'outlink', ok: true, keep: true, asset: false, discovery: true });
    recordFetch(m, { depth: 1, source: 'outlink', ok: true, keep: false, asset: false, discovery: false });
    recordFetch(m, { depth: 2, source: 'outlink', ok: false, keep: false, asset: false, discovery: false });

    expect(m.fetched).toBe(4);
    expect(m.ok).toBe(3);
    expect(m.keep).toBe(2);
    expect(m.asset).toBe(1);
    expect(m.discovery).toBe(1);
    expect(m.keepBySource).toEqual({ seed: 1, outlink: 1 });
    expect(m.byDepth[1]).toEqual({ fetched: 2, keep: 1 });
    expect(m.byDepth[2]).toEqual({ fetched: 1, keep: 0 });
  });

  it('harvestRate = keep / fetched，空时为 0', () => {
    expect(harvestRate(newMetrics('bfs'))).toBe(0);
    const m = newMetrics('focused');
    recordFetch(m, { depth: 0, source: 'seed', ok: true, keep: true, asset: false, discovery: true });
    recordFetch(m, { depth: 0, source: 'seed', ok: true, keep: false, asset: false, discovery: false });
    expect(harvestRate(m)).toBe(0.5);
  });

  it('formatMetrics 含模式与 harvest', () => {
    const m = newMetrics('focused');
    recordFetch(m, { depth: 0, source: 'seed', ok: true, keep: true, asset: true, discovery: false });
    const s = formatMetrics(m);
    expect(s).toContain('focused');
    expect(s).toContain('harvest rate');
  });

  it('compareMetrics 报告 focused 相对 bfs 的提升', () => {
    const f = newMetrics('focused');
    const b = newMetrics('bfs');
    for (let i = 0; i < 10; i++) recordFetch(f, { depth: 0, source: 'seed', ok: true, keep: i < 6, asset: false, discovery: i < 6 });
    for (let i = 0; i < 10; i++) recordFetch(b, { depth: 0, source: 'seed', ok: true, keep: i < 3, asset: false, discovery: i < 3 });
    const s = compareMetrics(f, b);
    expect(harvestRate(f)).toBeGreaterThan(harvestRate(b));
    expect(s).toContain('A/B');
    expect(s).toContain('100.0%'); // (0.6-0.3)/0.3 = 100%
  });
});
