import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { parseExtraction } from '../src/extraction/schema.js';
import { EntityRegistry, entityIdOf, similarityRatio } from '../src/extraction/registry.js';
import { loadEntitySeeds } from '../src/extraction/seed.js';
import type { PageExtraction } from '../src/extraction/schema.js';

function db(): InstanceType<typeof Database> {
  const d = new Database(':memory:');
  applySchema(d);
  return d;
}

const baseExt = (over: Partial<PageExtraction> = {}): PageExtraction => ({
  summary: 's',
  primary_topic: 't',
  language: 'en',
  assets: [],
  discovery: null,
  mentioned_entities: [],
  related_urls: [],
  keywords: [],
  extraction_confidence: 0.9,
  ...over,
});

describe('extraction schema', () => {
  it('宽松解析：缺字段补默认、坏枚举回落', () => {
    const p = parseExtraction({
      summary: 'hi',
      assets: [{ name: 'KiwiSDR', asset_type: 'weird', online_status: 'nope', freq_bands: 'HF' }],
      extraction_confidence: 5,
    });
    expect(p).not.toBeNull();
    expect(p!.assets[0].asset_type).toBeNull();
    expect(p!.assets[0].online_status).toBe('unknown');
    expect(p!.mentioned_entities).toEqual([]);
    expect(p!.extraction_confidence).toBe(0.5); // 越界回落
  });

  it('非对象返回 null', () => {
    expect(parseExtraction(42)).toBeNull();
  });
});

describe('similarityRatio', () => {
  it('相同=1，空=0，近似高', () => {
    expect(similarityRatio('kiwisdr', 'kiwisdr')).toBe(1);
    expect(similarityRatio('', 'x')).toBe(0);
    expect(similarityRatio('kiwisdr', 'kiwisdrr')).toBeGreaterThan(0.85);
  });
});

describe('EntityRegistry 归并', () => {
  it('seed 幂等，别名可解析到 canonical', () => {
    const d = db();
    const reg = new EntityRegistry(d);
    reg.seed(loadEntitySeeds());
    const n = reg.entityCount();
    reg.seed(loadEntitySeeds()); // 再次 seed 不应重复
    expect(reg.entityCount()).toBe(n);

    // "Kiwi SDR" 别名归并到 KiwiSDR
    const r = reg.resolve({ surface: 'Kiwi SDR', canonical: null, kind: 'software' }, null);
    expect(r.created).toBe(false);
    expect(r.entityId).toBe(entityIdOf('KiwiSDR', 'software'));
  });

  it('大小写/标点不同的写法归并到同一实体', () => {
    const d = db();
    const reg = new EntityRegistry(d);
    const a = reg.resolve({ surface: 'OpenWebRX', canonical: 'OpenWebRX', kind: 'software' }, 'p1');
    const b = reg.resolve({ surface: 'open webrx', canonical: null, kind: 'software' }, 'p2');
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.entityId).toBe(a.entityId);
    expect(reg.entityCount()).toBe(1);
  });

  it('近似拼写(编辑距离)归并到既有实体', () => {
    const d = db();
    const reg = new EntityRegistry(d);
    reg.resolve({ surface: 'PhantomSDR', canonical: 'PhantomSDR', kind: 'software' }, 'p1');
    const r = reg.resolve({ surface: 'PhantomSDRR', canonical: 'PhantomSDRR', kind: 'software' }, 'p2');
    expect(r.created).toBe(false);
    expect(reg.entityCount()).toBe(1);
  });

  it('saveExtraction 落 page_extractions + mention_count + asset 实例', () => {
    const d = db();
    const reg = new EntityRegistry(d);
    reg.seed(loadEntitySeeds());
    const before = reg.getEntity(entityIdOf('KiwiSDR', 'software'))!;

    const ext = baseExt({
      mentioned_entities: [
        { surface: 'KiwiSDR', canonical: 'KiwiSDR', kind: 'software', layer: '器', role_in_page: 'subject', confidence: 0.9 },
        { surface: 'OpenWebRX', canonical: 'OpenWebRX', kind: 'software', layer: '器', role_in_page: 'mentioned', confidence: 0.8 },
      ],
      assets: [
        { name: 'KiwiSDR', canonical: 'KiwiSDR', asset_type: 'instance', vendor_or_org: null, version: null, instance_url: 'http://sdr.example:8073', location: 'Berlin', freq_bands: ['HF'], online_status: 'online', evidence: null },
      ],
    });
    const r = reg.saveExtraction('page1', ext, 'deepseek-v4-flash');
    expect(r.entities).toBe(2);
    expect(r.instances).toBe(1);
    expect(reg.hasExtraction('page1')).toBe(true);

    const after = reg.getEntity(entityIdOf('KiwiSDR', 'software'))!;
    expect(after.mention_count).toBe(before.mention_count + 1);
    expect(after.instance_count).toBe(before.instance_count + 1);

    const inst = d.prepare('SELECT * FROM asset_instances').all();
    expect(inst).toHaveLength(1);

    // 重复保存同页同实例不应二次累加实例
    const r2 = reg.saveExtraction('page1', ext, 'deepseek-v4-flash');
    expect(r2.instances).toBe(0);
  });

  it('低置信新实体标 needs_review', () => {
    const d = db();
    const reg = new EntityRegistry(d);
    const r = reg.resolve({ surface: 'MysterySDR', canonical: 'MysterySDR', kind: 'software', confidence: 0.2 }, 'p');
    expect(reg.getEntity(r.entityId)!.needs_review).toBe(1);
  });
});

describe('loadEntitySeeds', () => {
  it('包含 KiwiSDR 且 kind 合法', () => {
    const seeds = loadEntitySeeds();
    const kiwi = seeds.find((s) => s.canonical === 'KiwiSDR');
    expect(kiwi).toBeDefined();
    expect(kiwi!.kind).toBe('software');
  });
});
