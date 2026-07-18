import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applySchema } from '../src/storage/schema.js';
import { ensureJobTable, jobProgress } from '../src/crawl-job.js';
import { urlHash, normalizeUrl } from '../src/normalize.js';

type DB = InstanceType<typeof Database>;

function freshDb(): DB {
  const db = new Database(':memory:');
  applySchema(db);
  ensureJobTable(db);
  return db;
}

function insertJob(db: DB, jobId: string, pagesStart: number, extStart: number, target: number): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO crawl_jobs (job_id, question, status, created_at, updated_at, pages_start, ext_start, crawl_target)
     VALUES (?, 'q', 'crawling', ?, ?, ?, ?, ?)`,
  ).run(jobId, now, now, pagesStart, extStart, target);
}

/** 插入一个 keep 页（is_discovery=1 → 进 v_keep_pages）。 */
function seedKeepPage(db: DB, url: string): void {
  const norm = normalizeUrl(url);
  const h = urlHash(norm);
  db.prepare(
    `INSERT INTO pages (url_hash, url, normalized_url, domain, status, title, text, fetched_at)
     VALUES (?, ?, ?, ?, 'ok', 't', 'body', ?)`,
  ).run(h, url, norm, new URL(url).hostname, new Date().toISOString());
  db.prepare(
    `INSERT INTO page_labels (url_hash, provider, is_asset, is_discovery, role, model)
     VALUES (?, 'test', 0, 1, 'hub', 'test')`,
  ).run(h);
}

describe('jobProgress', () => {
  it('job 不存在或缺基线返回 null', () => {
    const db = freshDb();
    expect(jobProgress(db, 'missing')).toBeNull();
    db.close();
  });

  it('空进度：fetched=0, crawlPct=0, backlog=0', () => {
    const db = freshDb();
    insertJob(db, 'j1', 0, 0, 10);
    const p = jobProgress(db, 'j1')!;
    expect(p).not.toBeNull();
    expect(p.fetched).toBe(0);
    expect(p.target).toBe(10);
    expect(p.crawlPct).toBe(0);
    expect(p.backlog).toBe(0);
    expect(p.extractPct).toBe(0);
    db.close();
  });

  it('按基线 delta 算 fetched，keep 未抽页计入 backlog', () => {
    const db = freshDb();
    insertJob(db, 'j1', 0, 0, 10);
    for (let i = 0; i < 5; i++) seedKeepPage(db, `https://a.com/${i}`);
    const p = jobProgress(db, 'j1')!;
    expect(p.fetched).toBe(5);
    expect(p.crawlPct).toBe(0.5);
    expect(p.backlog).toBe(5); // keep 且未抽取
    expect(p.extracted).toBe(0);
    expect(p.extractPct).toBe(0); // 0 / (0 + 5)
    db.close();
  });

  it('fetched 用 pages_start 基线，crawlPct 上限 1', () => {
    const db = freshDb();
    insertJob(db, 'j1', 2, 0, 3); // 已有 2 页基线，目标 3
    for (let i = 0; i < 6; i++) seedKeepPage(db, `https://b.com/${i}`);
    const p = jobProgress(db, 'j1')!;
    expect(p.fetched).toBe(4); // 6 - 2
    expect(p.crawlPct).toBe(1); // min(1, 4/3)
    db.close();
  });
});
