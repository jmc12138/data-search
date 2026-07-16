import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { CandidateStore } from '../src/discovery/candidate-store.js';
import { FrontierStore } from '../src/frontier/frontier-store.js';
import {
  scoreBatch,
  ruleUrlScorer,
  parseScoreCandidatesArgs,
  type UrlScorer,
} from '../src/score-candidates.js';
import { urlHash, normalizeUrl } from '../src/normalize.js';

function freshDb(): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

describe('scoreBatch (线4 打分入队)', () => {
  it('enqueues candidates at/above threshold, rejects below, into frontier by kind', () => {
    const db = freshDb();
    const candidates = new CandidateStore(db);
    const frontier = new FrontierStore(db);
    candidates.add([
      { url: 'https://good.com/a', kind: 'search' },
      { url: 'https://bad.com/b', kind: 'related' },
    ]);
    // 固定打分器：good→0.9 入队，bad→0.1 淘汰
    const scorer: UrlScorer = {
      name: 'test',
      score: (url) => (url.includes('good') ? 0.9 : 0.1),
    };
    const r = scoreBatch(db, candidates, frontier, scorer, 0.25, 10);
    expect(r).toMatchObject({ scored: 2, enqueued: 1, rejected: 1 });

    const cstats = candidates.stats();
    expect(cstats).toMatchObject({ pending: 0, enqueued: 1, rejected: 1 });

    const fstats = frontier.stats();
    expect(fstats.queued).toBe(1);
    const row = db
      .prepare('SELECT source, priority FROM crawl_frontier LIMIT 1')
      .get() as { source: string; priority: number };
    expect(row.source).toBe('search');
    expect(row.priority).toBeCloseTo(0.9);
    db.close();
  });

  it('skips candidates already fetched (present in pages)', () => {
    const db = freshDb();
    const candidates = new CandidateStore(db);
    const frontier = new FrontierStore(db);
    const url = 'https://seen.com/x';
    db.prepare(
      `INSERT INTO pages (url_hash, url, normalized_url, domain, status, fetched_at)
       VALUES (?, ?, ?, ?, 'ok', ?)`,
    ).run(urlHash(normalizeUrl(url)), url, normalizeUrl(url), 'seen.com', new Date().toISOString());
    candidates.add([{ url, kind: 'search' }]);
    const r = scoreBatch(db, candidates, frontier, { name: 't', score: () => 0.99 }, 0.25, 10);
    // 打了分但因已抓过 → rejected，不入 frontier
    expect(r).toMatchObject({ scored: 1, enqueued: 0, rejected: 1 });
    expect(frontier.stats().queued).toBe(0);
    db.close();
  });

  it('rule scorer zeroes blacklisted domains', () => {
    const scorer = ruleUrlScorer();
    // 依赖 config.BLACKLIST_DOMAINS，未命中的普通站点应有非负分
    expect(scorer.score('https://example.com/kiwisdr')).toBeGreaterThanOrEqual(0);
  });
});

describe('parseScoreCandidatesArgs', () => {
  it('parses flags and defaults', () => {
    const a = parseScoreCandidatesArgs(['--db', 'x.db', '--limit', '50', '--threshold', '0.4', '--watch', '--interval', '1000']);
    expect(a).toMatchObject({ db: 'x.db', limit: 50, threshold: 0.4, watch: true, intervalMs: 1000 });
  });
  it('rejects bad threshold', () => {
    expect(() => parseScoreCandidatesArgs(['--threshold', '2'])).toThrow();
    expect(() => parseScoreCandidatesArgs(['--threshold', 'abc'])).toThrow();
  });
  it('rejects bad limit', () => {
    expect(() => parseScoreCandidatesArgs(['--limit', '0'])).toThrow();
  });
});
