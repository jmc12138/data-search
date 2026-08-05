import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase, type SqliteDatabase } from '../src/storage/database.js';
import { mergeEntityBundle, mergePageBundle, mergeReferenceBundle, mergeRunSnapshot } from '../src/publication/target-writer.js';
import type { EntityBundle, PageBundle, PublishContext } from '../src/publication/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openPair(): { source: SqliteDatabase; target: SqliteDatabase; context: PublishContext } {
  const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-target-'));
  tempDirs.push(dir);
  const source = openWritableDatabase(join(dir, 'source.sqlite'));
  const target = openWritableDatabase(join(dir, 'target.sqlite'));
  for (const db of [source, target]) db.prepare('DELETE FROM publish_outbox').run();
  target.prepare("INSERT INTO publish_sources (source_id, display_name, path_fingerprint, created_at) VALUES ('source-1', 'Underwater', 'source-fp', '2026-08-04T00:00:00.000Z')").run();
  target.prepare("INSERT INTO publish_batches (batch_id, source_id, seq_from, seq_to, status, started_at) VALUES ('batch-1', 'source-1', 1, 99, 'running', '2026-08-04T00:00:00.000Z')").run();
  return { source, target, context: { sourceId: 'source-1', batchId: 'batch-1', sourceDb: source, targetDb: target } };
}

function closePair(source: SqliteDatabase, target: SqliteDatabase): void {
  closeDatabase(source);
  closeDatabase(target);
}

function pageBundle(overrides: Partial<PageBundle['page']> = {}): PageBundle {
  return {
    page: {
      url_hash: 'p1',
      url: 'https://example.test',
      normalized_url: 'https://example.test/',
      domain: 'example.test',
      status: 'ok',
      text: 'useful page',
      title: 'Example',
      fetched_at: '2026-08-04T00:01:00.000Z',
      content_hash: 'page-v1',
      ...overrides,
    },
    links: [{ from_url_hash: 'p1', to_url: 'https://linked.test', anchor: 'linked' }],
    labels: [],
    extraction: null,
    pageEntities: [],
    aggregator: null,
    aggregatorSummary: null,
  };
}

describe('publication target writer', () => {
  it('publishes a page bundle and is idempotent on replay', () => {
    const { source, target, context } = openPair();
    const first = mergePageBundle(context, pageBundle());
    const second = mergePageBundle(context, pageBundle());

    expect(first.inserted).toBeGreaterThan(0);
    expect(second.inserted).toBe(0);
    expect((target.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n).toBe(1);
    expect((target.prepare('SELECT COUNT(*) AS n FROM links').get() as { n: number }).n).toBe(1);
    expect((target.prepare('SELECT target_key FROM publish_record_map WHERE table_name=\'pages\'').get() as { target_key: string }).target_key).toBe('p1');
    closePair(source, target);
  });

  it('does not replace a successful target page with a failed source page', () => {
    const { source, target, context } = openPair();
    mergePageBundle(context, pageBundle());
    const failed = mergePageBundle(context, pageBundle({ status: 'failed', text: '', fetched_at: '2026-08-04T00:02:00.000Z', content_hash: null }));

    expect(failed.skipped).toBeGreaterThan(0);
    expect((target.prepare("SELECT status, text FROM pages WHERE url_hash='p1'").get() as { status: string; text: string })).toEqual({ status: 'ok', text: 'useful page' });
    closePair(source, target);
  });

  it('maps source entities to one target entity and deduplicates instances', () => {
    const { source, target, context } = openPair();
    const entity: EntityBundle = {
      entity: { entity_id: 'source-e1', canonical: 'HydroNet', canonical_norm: 'hydronet', kind: 'software', updated_at: '2026-08-04T00:01:00.000Z' },
      aliases: [{ alias_norm: 'hydro-net', entity_id: 'source-e1' }],
      pageEntities: [],
      domains: [],
      instances: [{ instance_id: 'source-i1', entity_id: 'source-e1', url: 'https://example.test', host: 'example.test', port: 443, updated_at: '2026-08-04T00:01:00.000Z' }],
      githubRepo: null,
      protocolSummary: null,
      domainSummaries: [],
    };

    mergeEntityBundle(context, entity);
    mergeEntityBundle(context, entity);

    expect((target.prepare("SELECT COUNT(*) AS n FROM entities WHERE canonical_norm='hydronet'").get() as { n: number }).n).toBe(1);
    expect((target.prepare('SELECT COUNT(*) AS n FROM asset_instances').get() as { n: number }).n).toBe(1);
    expect((target.prepare('SELECT COUNT(*) AS n FROM entity_aliases').get() as { n: number }).n).toBe(1);
    expect((target.prepare('SELECT COUNT(*) AS n FROM publish_entity_map').get() as { n: number }).n).toBe(1);
    closePair(source, target);
  });

  it('maps page entity relationships inside the page transaction', () => {
    const { source, target, context } = openPair();
    source.prepare("INSERT INTO entities (entity_id, canonical, canonical_norm, kind) VALUES ('source-e1', 'HydroNet', 'hydronet', 'software')").run();
    const bundle = pageBundle();
    bundle.pageEntities = [{ url_hash: 'p1', entity_id: 'source-e1', kind: 'software', role_in_page: 'listed' }];

    const result = mergePageBundle(context, bundle);

    expect(result.conflicts).toBe(0);
    expect((target.prepare('SELECT COUNT(*) AS n FROM page_entities').get() as { n: number }).n).toBe(1);
    closePair(source, target);
  });

  it('publishes reference data and run snapshots without copying scheduler tables', () => {
    const { source, target, context } = openPair();
    const reference = mergeReferenceBundle(context, {
      domains: [{ domain_id: 'test_domain', name_zh: '测试领域' }],
      categories: [{ kind: 'software', domain_id: 'test_domain', category_slug: 'test', name_zh: '测试分类' }],
      domainLabels: [{ domain: 'example.test', provider: 'qwen4b', is_asset: 1, updated_at: '2026-08-04T00:01:00.000Z' }],
    });
    const snapshot = mergeRunSnapshot(context, {
      run_id: 'run-1',
      status: 'running',
      started_at: '2026-08-04T00:00:00.000Z',
      report_json: null,
      llm_usd: 1.25,
      serper_calls: 4,
    });

    expect(reference.updated).toBe(3);
    expect(snapshot.inserted).toBe(1);
    expect((target.prepare("SELECT name_zh FROM domains WHERE domain_id='test_domain'").get() as { name_zh: string }).name_zh).toBe('测试领域');
    expect((target.prepare('SELECT COUNT(*) AS n FROM published_run_snapshots').get() as { n: number }).n).toBe(1);
    expect((target.prepare("SELECT COUNT(*) AS n FROM crawl_frontier").get() as { n: number }).n).toBe(0);
    closePair(source, target);
  });
});
