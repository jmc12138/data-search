import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { openWritableDatabase } from '../src/storage/database.js';
import { softwarePage } from '../src/dashboard/data.js';
import { ensureGithubTable } from '../src/github/enrich.js';

function db(): InstanceType<typeof Database> {
  return openWritableDatabase(':memory:');
}

function addEntity(
  d: InstanceType<typeof Database>,
  o: { id: string; canonical: string; repo?: string; homepage?: string; vendor?: string; lang?: string; category?: string },
): void {
  d.prepare(
    `INSERT INTO entities (entity_id, canonical, kind, category, repo_url, homepage, vendor_or_org, lang, mention_count, instance_count, needs_review)
     VALUES (?, ?, 'software', ?, ?, ?, ?, ?, 1, 0, 0)`,
  ).run(o.id, o.canonical, o.category ?? null, o.repo ?? null, o.homepage ?? null, o.vendor ?? null, o.lang ?? null);
}

function addGithub(
  d: InstanceType<typeof Database>,
  o: { entityId: string; canonical: string; repo?: string; homepage?: string; vendor?: string; lang?: string; category?: string; status?: string },
): void {
  ensureGithubTable(d);
  d.prepare(
    `INSERT INTO github_repos (entity_id, canonical, repo_url, homepage, vendor, language, category, status, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(o.entityId, o.canonical, o.repo ?? null, o.homepage ?? null, o.vendor ?? null, o.lang ?? null, o.category ?? null, o.status ?? 'ok', new Date().toISOString());
}

describe('softwarePage 字段合并（摘要优先、实体兜底）', () => {
  it('无 github_repos 表时用实体字段，hasSummary=0', () => {
    const d = db();
    addEntity(d, { id: 'e1', canonical: 'Foo', repo: 'https://ent/foo', vendor: 'entV' });
    const { rows } = softwarePage(d, { offset: 0, limit: 10 });
    expect(rows[0]).toMatchObject({ canonical: 'Foo', repoUrl: 'https://ent/foo', vendor: 'entV', hasSummary: 0 });
    d.close();
  });

  it('有成功摘要时摘要字段优先，hasSummary=1', () => {
    const d = db();
    addEntity(d, { id: 'e1', canonical: 'Bar', repo: 'https://ent/bar', homepage: 'https://ent-home', vendor: 'entV', lang: 'C', category: '其他' });
    addGithub(d, { entityId: 'e1', canonical: 'Bar', repo: 'https://gh/bar', homepage: 'https://gh-home', vendor: 'ghV', lang: 'Rust', category: 'sdr_rx', status: 'ok' });
    const { rows } = softwarePage(d, { offset: 0, limit: 10 });
    expect(rows[0]).toMatchObject({
      canonical: 'Bar',
      repoUrl: 'https://gh/bar',
      homepage: 'https://gh-home',
      vendor: 'ghV',
      lang: 'Rust',
      category: 'sdr_rx',
      hasSummary: 1,
    });
    d.close();
  });

  it('摘要缺某字段时回退到实体字段', () => {
    const d = db();
    addEntity(d, { id: 'e1', canonical: 'Baz', repo: 'https://ent/baz', vendor: 'entV', lang: 'Go' });
    addGithub(d, { entityId: 'e1', canonical: 'Baz', repo: 'https://gh/baz', status: 'ok' }); // 无 vendor/lang
    const { rows } = softwarePage(d, { offset: 0, limit: 10 });
    expect(rows[0]).toMatchObject({ repoUrl: 'https://gh/baz', vendor: 'entV', lang: 'Go' });
    d.close();
  });

  it('仅有非 ok 摘要行时仍取其字段（与详情卡片取行规则一致），但 hasSummary=0', () => {
    const d = db();
    addEntity(d, { id: 'e1', canonical: 'Qux', repo: null });
    addGithub(d, { entityId: 'e1', canonical: 'Qux', repo: 'https://gh/qux', status: 'error' });
    const { rows } = softwarePage(d, { offset: 0, limit: 10 });
    expect(rows[0].repoUrl).toBe('https://gh/qux');
    expect(rows[0].hasSummary).toBe(0);
    d.close();
  });
});
