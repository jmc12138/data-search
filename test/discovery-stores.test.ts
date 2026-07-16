import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { CandidateStore } from '../src/discovery/candidate-store.js';
import { KeywordStore, normalizeKeyword } from '../src/discovery/keyword-store.js';

function freshDb(): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

describe('CandidateStore', () => {
  it('adds candidates, dedups by normalized url, and lists pending FIFO', () => {
    const db = freshDb();
    const store = new CandidateStore(db);
    const added = store.add([
      { url: 'https://a.com/x', kind: 'search', origin: 'kiwisdr' },
      { url: 'https://a.com/x/', kind: 'related', origin: 'p1' }, // 规范化后同 URL → 去重
      { url: 'https://b.com/y', kind: 'related', origin: 'p1' },
    ]);
    expect(added).toBe(2);
    const pending = store.pending(10);
    expect(pending.length).toBe(2);
    expect(pending.map((c) => c.url)).toEqual(['https://a.com/x', 'https://b.com/y']);
    db.close();
  });

  it('drops empty / non-http urls', () => {
    const db = freshDb();
    const store = new CandidateStore(db);
    const added = store.add([
      { url: '', kind: 'search' },
      { url: '   ', kind: 'search' },
      { url: 'not a url', kind: 'search' },
      { url: 'https://ok.com/', kind: 'search' },
    ]);
    expect(added).toBe(1);
    db.close();
  });

  it('marks enqueued/rejected and reflects in stats', () => {
    const db = freshDb();
    const store = new CandidateStore(db);
    store.add([
      { url: 'https://a.com/x', kind: 'search' },
      { url: 'https://b.com/y', kind: 'search' },
      { url: 'https://c.com/z', kind: 'related' },
    ]);
    const pending = store.pending(10);
    store.mark(pending[0].url_hash, 'enqueued', 0.8);
    store.mark(pending[1].url_hash, 'rejected', 0.1);
    const s = store.stats();
    expect(s).toMatchObject({ pending: 1, enqueued: 1, rejected: 1, total: 3 });
    expect(store.pending(10).length).toBe(1);
    db.close();
  });
});

describe('KeywordStore', () => {
  it('normalizeKeyword folds whitespace and case', () => {
    expect(normalizeKeyword('  KiwiSDR  Receiver ')).toBe('kiwisdr receiver');
    expect(normalizeKeyword('OpenWebRX\tSoftware')).toBe('openwebrx software');
  });

  it('adds keywords, dedups by normalized form', () => {
    const db = freshDb();
    const store = new KeywordStore(db);
    const added = store.add([
      { keyword: 'KiwiSDR receiver', originEntity: 'software:kiwisdr' },
      { keyword: 'kiwisdr  receiver' }, // 归一化后相同 → 去重
      { keyword: 'WebSDR list' },
      { keyword: '   ' }, // 空 → 丢弃
    ]);
    expect(added).toBe(2);
    expect(store.pending(10).length).toBe(2);
    db.close();
  });

  it('marks done with result count and updates stats', () => {
    const db = freshDb();
    const store = new KeywordStore(db);
    store.add([{ keyword: 'a b' }, { keyword: 'c d' }]);
    const pending = store.pending(10);
    store.mark(pending[0].keyword_norm, 'done', 7);
    const s = store.stats();
    expect(s).toMatchObject({ pending: 1, done: 1, total: 2 });
    db.close();
  });
});
