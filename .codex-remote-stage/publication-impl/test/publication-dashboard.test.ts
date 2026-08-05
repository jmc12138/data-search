import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openWritableDatabase } from '../src/storage/database.js';
import { publicationStatus } from '../src/dashboard/publication.js';
import { handleRequest } from '../src/interfaces/http/server.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function response(): { code: number; headers: Record<string, string>; body: string; writeHead(code: number, headers: Record<string, string>): void; end(body?: string): void; on(): void } {
  return { code: 0, headers: {}, body: '', writeHead(code, headers) { this.code = code; this.headers = headers; }, end(body = '') { this.body = body; }, on() {} };
}

describe('publication dashboard status', () => {
  it('reports source backlog, latest batch and delayed health without paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-dashboard-'));
    tempDirs.push(dir);
    const db = openWritableDatabase(join(dir, 'main.sqlite'));
    const now = new Date().toISOString();
    db.prepare("INSERT INTO publish_sources(source_id,display_name,path_fingerprint,last_source_seq,last_source_seen_at,created_at) VALUES ('source-1','Underwater','fingerprint',12,?,'2026-08-03T00:00:00.000Z')").run(now);
    db.prepare("INSERT INTO publish_watermarks(source_id,last_seq,last_published_at,consecutive_failures,updated_at) VALUES ('source-1',8,?,0,?)").run(now, now);
    db.prepare("INSERT INTO publish_batches(batch_id,source_id,seq_from,seq_to,status,started_at) VALUES ('batch-1','source-1',1,8,'done','2026-08-04T00:00:00.000Z')").run();

    const status = publicationStatus(db);
    expect(status.health).toBe('publishing');
    expect(status.sources[0]).toMatchObject({ displayName: 'Underwater', lastSourceSeq: 12, lastPublishedSeq: 8, backlog: 4 });
    expect(JSON.stringify(status)).not.toContain('fingerprint');

    const res = response();
    handleRequest(db, join(dir, 'main.sqlite'), { method: 'GET', url: '/api/publication' } as never, res as never);
    expect(res.code).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    closeDatabase(db);
  });

  it('uses source observation as the heartbeat when no new events are published', () => {
    const dir = mkdtempSync(join(tmpdir(), 'data-search-publication-dashboard-'));
    tempDirs.push(dir);
    const db = openWritableDatabase(join(dir, 'main.sqlite'));
    const now = new Date().toISOString();
    db.prepare("INSERT INTO publish_sources(source_id,display_name,path_fingerprint,last_source_seq,last_source_seen_at,created_at) VALUES ('source-1','Underwater','fingerprint',0,?,'2026-08-03T00:00:00.000Z')").run(now);
    db.prepare("INSERT INTO publish_watermarks(source_id,last_seq,last_published_at,consecutive_failures,updated_at) VALUES ('source-1',0,'2026-07-01T00:00:00.000Z',0,?)").run(now);

    expect(publicationStatus(db).health).toBe('healthy');
    closeDatabase(db);
  });
});
