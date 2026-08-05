import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openReadOnlyDatabase, openWritableDatabase } from '../src/storage/database.js';
import { markSearchDirty, isSearchDirty } from '../src/storage/index-state.js';
import { maintainSearchIndexes } from '../src/publication/index-maintainer.js';
import { collectDocs, docHash, indexStats, keywordSearch, vectorSearch } from '../src/search/store.js';
import { handleRequest, parseServerArgs } from '../src/interfaces/http/server.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeRes(): { code: number; headers: Record<string, string>; body: string; writeHead(code: number, headers: Record<string, string>): void; end(body?: string): void; on(event: string, cb: () => void): void } {
  return { code: 0, headers: {}, body: '', writeHead(code, headers) { this.code = code; this.headers = headers; }, end(body = '') { this.body = body; }, on() {} };
}

describe('publication index ownership', () => {
  it('rebuilds FTS on the publisher side and clears dirty state', async () => {
    const db = openWritableDatabase(':memory:');
    db.prepare("INSERT INTO entities (entity_id,canonical,canonical_norm,kind,description) VALUES ('e1','Searchable','searchable','software','searchable body')").run();
    markSearchDirty(db);
    expect(isSearchDirty(db)).toBe(true);
    const result = await maintainSearchIndexes(db);
    expect(result.fts).toBeGreaterThanOrEqual(1);
    expect(result.indexPending).toBe(false);
    expect(isSearchDirty(db)).toBe(false);
    expect(keywordSearch(db, 'searchable', 'all', 5)).toHaveLength(1);
    closeDatabase(db);
  });

  it('refreshes an existing vector index without embedding unchanged documents', async () => {
    const db = openWritableDatabase(':memory:');
    db.prepare("INSERT INTO entities (entity_id,canonical,canonical_norm,kind,description) VALUES ('e1','Searchable','searchable','software','searchable body')").run();
    const document = collectDocs(db).find((item) => item.ref === 'e1');
    expect(document).toBeDefined();
    db.exec('ALTER TABLE search_vec ADD COLUMN hash TEXT');
    db.prepare('INSERT INTO search_vec(kind,ref,title,url,body,vec,dim,hash) VALUES (?,?,?,?,?,?,?,?)').run(
      document?.kind, document?.ref, document?.title, document?.url, document?.body, Buffer.from(new Float32Array([1]).buffer), 1, docHash(document!),
    );

    const result = await maintainSearchIndexes(db);
    expect(result.vec).toBe(1);
    expect(indexStats(db).vec).toBe(1);
    closeDatabase(db);
  });

  it('does not serve stale vector rows while publisher index maintenance is pending', async () => {
    const db = openWritableDatabase(':memory:');
    db.prepare("INSERT INTO entities (entity_id,canonical,canonical_norm,kind,description) VALUES ('e1','Searchable','searchable','software','searchable body')").run();
    db.prepare('INSERT INTO search_vec(kind,ref,title,url,body,vec,dim) VALUES (?,?,?,?,?,?,?)').run(
      'software', 'e1', 'Searchable', null, 'searchable body', Buffer.from(new Float32Array([1]).buffer), 1,
    );
    markSearchDirty(db);

    await expect(vectorSearch(db, 'searchable', 'all', 5)).resolves.toEqual([]);
    closeDatabase(db);
  });

  it('keeps read-only Web queries from creating missing index tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-web-ro-'));
    tempDirs.push(dir);
    const path = join(dir, 'main.sqlite');
    const writable = openWritableDatabase(path);
    closeDatabase(writable);
    const readonly = openReadOnlyDatabase(path);
    expect(indexStats(readonly)).toEqual({ fts: 0, vec: 0 });
    expect(keywordSearch(readonly, 'anything', 'all', 5)).toEqual([]);
    const res = fakeRes();
    handleRequest(readonly, path, { method: 'GET', url: '/api/search/stats' } as never, res as never);
    expect(res.code).toBe(200);
    closeDatabase(readonly);
  });

  it('parses an isolated runtime ledger path for Web', () => {
    const defaults = parseServerArgs([]);
    expect(defaults.runtimeDb).toContain('.web-runtime.db');
    expect(parseServerArgs(['--db', '/main.sqlite', '--runtime-db', '/runtime.sqlite']).runtimeDb).toBe('/runtime.sqlite');
  });
});
