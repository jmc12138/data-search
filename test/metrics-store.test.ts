import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { newMetrics, recordFetch, harvestRate } from '../src/crawl/metrics.js';
import { MetricsStore, type RunMeta } from '../src/crawl/metrics-store.js';

type DB = InstanceType<typeof Database>;

function freshDb(): DB {
  const db = new Database(':memory:') as DB;
  applySchema(db);
  return db;
}

const meta = (over: Partial<RunMeta> = {}): RunMeta => ({
  startedAt: '2026-07-16T00:00:00.000Z',
  finishedAt: '2026-07-16T00:00:10.000Z',
  seeds: 3,
  maxPages: 100,
  note: '分类 glm-5.2 | 语义 BGE-M3 | robots 开',
  ...over,
});

describe('MetricsStore', () => {
  it('saveRun 落库并可读回，JSON 字段(keepBySource/byDepth)往返一致', () => {
    const db = freshDb();
    const store = new MetricsStore(db);
    const m = newMetrics('focused');
    recordFetch(m, { depth: 0, source: 'seed', ok: true, keep: true, asset: true, discovery: false });
    recordFetch(m, { depth: 1, source: 'outlink', ok: true, keep: true, asset: false, discovery: true });
    recordFetch(m, { depth: 1, source: 'outlink', ok: true, keep: false, asset: false, discovery: false });
    m.enqueued = 7;
    m.blocked = 2;
    m.saturationSkipped = 1;

    const runId = store.saveRun(m, meta());
    expect(runId).toBeTruthy();
    expect(store.count()).toBe(1);

    const [r] = store.listRuns();
    expect(r.runId).toBe(runId);
    expect(r.mode).toBe('focused');
    expect(r.fetched).toBe(3);
    expect(r.keep).toBe(2);
    expect(r.asset).toBe(1);
    expect(r.discovery).toBe(1);
    expect(r.enqueued).toBe(7);
    expect(r.blocked).toBe(2);
    expect(r.skipped).toBe(1);
    expect(r.harvestRate).toBeCloseTo(harvestRate(m), 6);
    expect(r.durationMs).toBe(10000);
    expect(r.seeds).toBe(3);
    expect(r.maxPages).toBe(100);
    expect(r.keepBySource).toEqual({ seed: 1, outlink: 1 });
    expect(r.byDepth[1]).toEqual({ fetched: 2, keep: 1 });
    expect(r.note).toContain('BGE-M3');
    db.close();
  });

  it('listRuns 按开始时间倒序、limit 生效', () => {
    const db = freshDb();
    const store = new MetricsStore(db);
    store.saveRun(newMetrics('focused'), meta({ startedAt: '2026-07-16T00:00:00.000Z' }));
    store.saveRun(newMetrics('bfs'), meta({ startedAt: '2026-07-16T01:00:00.000Z' }));
    store.saveRun(newMetrics('focused'), meta({ startedAt: '2026-07-16T02:00:00.000Z' }));

    const all = store.listRuns();
    expect(all).toHaveLength(3);
    expect(all[0].startedAt).toBe('2026-07-16T02:00:00.000Z');
    expect(all[2].startedAt).toBe('2026-07-16T00:00:00.000Z');

    const limited = store.listRuns(2);
    expect(limited).toHaveLength(2);
    expect(limited[0].startedAt).toBe('2026-07-16T02:00:00.000Z');
    db.close();
  });

  it('finishedAt 早于 startedAt 时 durationMs 兜底为 0（不为负）', () => {
    const db = freshDb();
    const store = new MetricsStore(db);
    store.saveRun(
      newMetrics('focused'),
      meta({ startedAt: '2026-07-16T00:00:10.000Z', finishedAt: '2026-07-16T00:00:00.000Z' }),
    );
    expect(store.listRuns()[0].durationMs).toBe(0);
    db.close();
  });
});
