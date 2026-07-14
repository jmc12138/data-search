import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { LabelRepository } from '../src/classification/label-repository.js';
import { applySchema } from '../src/storage/schema.js';

function fixture() {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(
    `INSERT INTO pages
     (url_hash, url, normalized_url, domain, status, title, text, fetched_at)
     VALUES (?, ?, ?, ?, 'ok', ?, ?, ?)`,
  ).run(
    'page-1',
    'https://example.com/',
    'https://example.com/',
    'example.com',
    'Example',
    'body',
    '2026-01-01T00:00:00.000Z',
  );
  db.prepare(
    'INSERT INTO links (from_url_hash, to_url, anchor) VALUES (?, ?, ?)',
  ).run('page-1', 'https://example.com/docs', 'Documentation');
  return db;
}

describe('LabelRepository', () => {
  it('selects unlabeled pages, loads links, and persists a label', () => {
    const db = fixture();
    const repository = new LabelRepository(db);
    const pages = repository.selectPages('glm-5.2', {
      redo: false,
      random: false,
      limit: 0,
    });
    expect(pages.map((page) => page.url_hash)).toEqual(['page-1']);
    expect(repository.linksFor('page-1')).toEqual({
      count: 1,
      anchors: ['Documentation'],
    });

    repository.saveLabel(
      pages[0],
      'glm-5.2',
      'glm-model',
      {
        is_asset: true,
        asset_type: 'software',
        is_discovery: false,
        discovery_type: null,
        role: 'code_repo',
        entity_name: 'Example',
        confidence: 0.9,
        evidence: 'test',
      },
      '{"raw":true}',
      '2026-02-01T00:00:00.000Z',
    );

    expect(repository.selectPages('glm-5.2', {
      redo: false,
      random: false,
      limit: 0,
    })).toEqual([]);
    expect(db.prepare(
      'SELECT is_asset, model, raw_json FROM page_labels',
    ).get()).toEqual({
      is_asset: 1,
      model: 'glm-model',
      raw_json: '{"raw":true}',
    });
    db.close();
  });

  it('supports redo and limit without leaking SQL into orchestration', () => {
    const db = fixture();
    const repository = new LabelRepository(db);
    repository.saveLabel(
      repository.selectPages('deepseek-pro', {
        redo: false,
        random: false,
        limit: 1,
      })[0],
      'deepseek-pro',
      'deepseek-model',
      {
        is_asset: false,
        asset_type: null,
        is_discovery: false,
        discovery_type: null,
        role: null,
        entity_name: null,
        confidence: 1,
        evidence: 'empty',
      },
      '{}',
    );
    expect(repository.selectPages('deepseek-pro', {
      redo: true,
      random: false,
      limit: 1,
    })).toHaveLength(1);
    db.close();
  });
});
