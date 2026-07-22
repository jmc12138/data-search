import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { instant } from '../../src/domain/ids.js';
import { openSqliteConnection, type SqliteConnection } from '../../src/infrastructure/sqlite/connection.js';
import { migrateDatabase } from '../../src/infrastructure/sqlite/migrator.js';
import { SqliteResourceRepository } from '../../src/infrastructure/sqlite/repositories/resource-repository.js';
import {
  canonicalizeSourceUrl,
  resourceFromSource,
  sourceResourceId,
  type SourceObservation,
} from '../../src/modules/web/source.js';
import { observationsFromSearchResults } from '../../src/modules/discovery/search-source.js';

const T0 = instant('2026-07-23T00:00:00.000Z');
const directories: string[] = [];
const connections: SqliteConnection[] = [];

afterEach(() => {
  for (const connection of connections.splice(0)) {
    if (connection.open) connection.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('SourceAdapter', () => {
  it('不同来源的 URL 变体得到同一 canonical Resource ID', () => {
    const first = canonicalizeSourceUrl('https://WWW.Example.com/manual/?utm_source=fixture&b=2&a=1#part');
    const second = canonicalizeSourceUrl('https://example.com/manual?a=1&b=2');

    expect(first).toBe('https://example.com/manual?a=1&b=2');
    expect(second).toBe(first);
    expect(sourceResourceId(first)).toBe(sourceResourceId(second));
  });

  it('seed/search/related/outlink provenance 幂等合并到一个 Resource', () => {
    const directory = mkdtempSync(join(tmpdir(), 'data-search-next-source-'));
    directories.push(directory);
    const database = openSqliteConnection({ filename: join(directory, 'next.db'), mode: 'read-write' });
    connections.push(database);
    migrateDatabase(database);
    const repository = new SqliteResourceRepository(database);
    const observations: SourceObservation[] = [
      { kind: 'seed', key: 'seed.csv:1', url: 'https://example.com/manual', discoveredAt: T0 },
      { kind: 'search', key: 'tavily:query:1', url: 'https://www.example.com/manual/?utm_medium=x', discoveredAt: T0 },
      { kind: 'related', key: 'document:one', url: 'https://example.com/manual#section', discoveredAt: T0 },
      { kind: 'outlink', key: 'document:two', url: 'https://example.com/manual/', discoveredAt: T0 },
    ];

    for (const observation of observations) {
      const resource = resourceFromSource(observation);
      repository.putResource(resource);
    }

    const stored = repository.getResource(sourceResourceId('https://example.com/manual'));
    expect(stored?.resource.canonicalKey).toBe('url:https://example.com/manual');
    expect(stored?.sources.map((source) => `${source.kind}:${source.key}`)).toEqual([
      'outlink:document:two',
      'related:document:one',
      'search:tavily:query:1',
      'seed:seed.csv:1',
    ]);
    expect(repository.putResource(resourceFromSource(observations[0]!)).created).toBe(false);
  });

  it('search results 转为可追踪 observation 并保留 provider 元数据', () => {
    const observations = observationsFromSearchResults({
      provider: 'tavily',
      query: 'KiwiSDR public receiver',
      discoveredAt: T0,
      results: [
        { url: 'https://example.com/a', title: 'A', snippet: 'first' },
        { url: 'https://example.com/a#section', title: 'A duplicate', snippet: 'second' },
      ],
    });

    expect(observations).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      kind: 'search',
      key: 'tavily:KiwiSDR public receiver:1',
      metadata: { provider: 'tavily', query: 'KiwiSDR public receiver', rank: 1, title: 'A' },
    });
    expect(resourceFromSource(observations[0]!).canonicalKey).toBe(
      resourceFromSource(observations[1]!).canonicalKey,
    );
  });
});
