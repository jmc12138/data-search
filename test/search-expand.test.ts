import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { KeywordStore } from '../src/discovery/keyword-store.js';
import { CandidateStore } from '../src/discovery/candidate-store.js';
import { searchBatch, parseSearchExpandArgs } from '../src/search-expand.js';
import { keywordsForEntity, keywordsForEntities } from '../src/discovery/keyword-gen.js';
import type { Retriever } from '../src/retriever/base.js';
import type { Hit } from '../src/models.js';

function freshDb(): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function fakeSearcher(map: Record<string, Hit[]>): Retriever {
  return {
    search: async (q: string) => map[q] ?? [],
  };
}

describe('keyword-gen (线2出口A)', () => {
  it('generates keywords only for searchable kinds', () => {
    expect(keywordsForEntity({ canonical: 'PhantomSDR', kind: 'software' })).toEqual([
      'PhantomSDR',
      'PhantomSDR online',
    ]);
    expect(keywordsForEntity({ canonical: 'Some Org', kind: 'organization' })).toEqual([]);
  });

  it('dedups across entities', () => {
    const kws = keywordsForEntities([
      { canonical: 'KiwiSDR', kind: 'software' },
      { canonical: 'KiwiSDR', kind: 'software' },
    ]);
    expect(kws).toEqual(['KiwiSDR', 'KiwiSDR online']);
  });
});

describe('searchBatch (线3 搜索扩展)', () => {
  it('searches pending keywords, writes search candidates, marks keywords done', async () => {
    const db = freshDb();
    const keywords = new KeywordStore(db);
    const candidates = new CandidateStore(db);
    keywords.add([{ keyword: 'kiwisdr' }, { keyword: 'websdr' }]);
    const searcher = fakeSearcher({
      kiwisdr: [{ url: 'https://a.com/1', title: '', snippet: '' }, { url: 'https://a.com/2', title: '', snippet: '' }],
      websdr: [{ url: 'https://b.com/1', title: '', snippet: '' }],
    });
    const rows = keywords.pending(10);
    const r = await searchBatch(keywords, candidates, searcher, rows, 1);
    expect(r).toMatchObject({ keywords: 2, candidates: 3 });
    expect(keywords.stats()).toMatchObject({ pending: 0, done: 2 });
    const cs = candidates.stats();
    expect(cs.pending).toBe(3);
    const kinds = db.prepare('SELECT DISTINCT kind FROM url_candidates').all() as Array<{ kind: string }>;
    expect(kinds).toEqual([{ kind: 'search' }]);
    db.close();
  });

  it('marks keyword skipped when searcher throws', async () => {
    const db = freshDb();
    const keywords = new KeywordStore(db);
    const candidates = new CandidateStore(db);
    keywords.add([{ keyword: 'boom' }]);
    const searcher: Retriever = { search: async () => { throw new Error('429'); } };
    const rows = keywords.pending(10);
    const r = await searchBatch(keywords, candidates, searcher, rows, 1);
    expect(r).toMatchObject({ keywords: 1, candidates: 0 });
    expect(keywords.stats()).toMatchObject({ skipped: 1 });
    db.close();
  });
});

describe('parseSearchExpandArgs', () => {
  it('parses flags', () => {
    const a = parseSearchExpandArgs(['--db', 'x.db', '--limit', '5', '--pages', '2', '--watch', '--interval', '2000']);
    expect(a).toMatchObject({ db: 'x.db', limit: 5, pages: 2, watch: true, intervalMs: 2000 });
  });
  it('rejects bad limit/pages', () => {
    expect(() => parseSearchExpandArgs(['--limit', '0'])).toThrow();
    expect(() => parseSearchExpandArgs(['--pages', '0'])).toThrow();
  });
});
