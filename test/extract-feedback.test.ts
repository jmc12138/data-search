import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { runExtract } from '../src/extract.js';
import { CandidateStore } from '../src/discovery/candidate-store.js';
import { KeywordStore } from '../src/discovery/keyword-store.js';
import type { Extractor } from '../src/extraction/extractor.js';
import type { PageExtraction } from '../src/extraction/schema.js';
import { urlHash, normalizeUrl } from '../src/normalize.js';

function seedKeepPage(dbPath: string, url: string, text: string): void {
  const db = new Database(dbPath);
  applySchema(db);
  const norm = normalizeUrl(url);
  const h = urlHash(norm);
  db.prepare(
    `INSERT INTO pages (url_hash, url, normalized_url, domain, status, title, text, fetched_at)
     VALUES (?, ?, ?, ?, 'ok', ?, ?, ?)`,
  ).run(h, url, norm, new URL(url).hostname, 'title', text, new Date().toISOString());
  db.prepare(
    `INSERT INTO page_labels (url_hash, provider, is_asset, is_discovery, role, model)
     VALUES (?, 'test', 0, 1, 'hub', 'test')`,
  ).run(h);
  db.close();
}

function fakeExtractor(ext: PageExtraction): Extractor {
  return { model: 'test-flash', extract: async () => ext };
}

const bigText = 'x'.repeat(2000);
let dir: string;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('runExtract 回灌 (线2 出口A+B)', () => {
  it('feeds related_urls to candidates and new entities to keywords', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ds-extract-'));
    const dbPath = join(dir, 'crawl.db');
    seedKeepPage(dbPath, 'https://host.example/page', bigText);

    const ext: PageExtraction = {
      page_class: 'software',
      relevance: 0.9,
      summary: 's',
      primary_topic: 't',
      language: 'en',
      software: [
        { name: 'ZzzNovelReceiver', canonical: 'ZzzNovelReceiver', category: '其他', repo_url: null, homepage: null, vendor_or_org: null, license: null, lang: null, supported_protocols: [], runs_on_hardware: [], evidence: null },
      ],
      protocols: [],
      assets: [],
      aggregator: null,
      related_urls: [
        { url: 'https://other.example/a', why: 'related' },
        { url: '/relative/b', why: 'relative link' },
      ],
      keywords: [],
      extraction_confidence: 0.9,
    };

    const r = await runExtract(
      { db: dbPath, limit: 10, concurrency: 1, feedback: true, watch: false, intervalMs: 0 },
      fakeExtractor(ext),
    );
    expect(r.done).toBe(1);

    const db = new Database(dbPath);
    const candidates = new CandidateStore(db);
    const keywords = new KeywordStore(db);

    // 出口B：2 条 related_urls（含相对链接解析成 https://host.example/relative/b）入候选，kind=related
    const cs = candidates.stats();
    expect(cs.pending).toBe(2);
    const urls = (db.prepare('SELECT url, kind FROM url_candidates ORDER BY url').all() as Array<{ url: string; kind: string }>);
    expect(urls.every((u) => u.kind === 'related')).toBe(true);
    expect(urls.map((u) => u.url)).toContain('https://host.example/relative/b');

    // 出口A：新实体 ZzzNovelReceiver → 2 个关键词（名本身 + "name online"）
    const ks = keywords.stats();
    expect(ks.pending).toBe(2);
    db.close();
  });

  it('feedback disabled writes no candidates/keywords', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ds-extract-'));
    const dbPath = join(dir, 'crawl.db');
    seedKeepPage(dbPath, 'https://host.example/page', bigText);
    const ext: PageExtraction = {
      page_class: 'software', relevance: 0.9, summary: 's', primary_topic: 't', language: 'en',
      software: [{ name: 'NewThing', canonical: 'NewThing', category: '其他', repo_url: null, homepage: null, vendor_or_org: null, license: null, lang: null, supported_protocols: [], runs_on_hardware: [], evidence: null }],
      protocols: [], assets: [], aggregator: null,
      related_urls: [{ url: 'https://x.example/a', why: null }],
      keywords: [], extraction_confidence: 0.9,
    };
    await runExtract(
      { db: dbPath, limit: 10, concurrency: 1, feedback: false, watch: false, intervalMs: 0 },
      fakeExtractor(ext),
    );
    const db = new Database(dbPath);
    expect(new CandidateStore(db).stats().total).toBe(0);
    expect(new KeywordStore(db).stats().total).toBe(0);
    db.close();
  });
});
