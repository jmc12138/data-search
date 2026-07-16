import Database from 'better-sqlite3';
import { normalizeUrl, urlHash, domainOf } from '../normalize.js';

type DB = InstanceType<typeof Database>;
type Statement = ReturnType<DB['prepare']>;

export type CandidateKind = 'search' | 'related';
export type CandidateStatus = 'pending' | 'enqueued' | 'rejected';

export interface CandidateInput {
  url: string;
  kind: CandidateKind;
  origin?: string | null;
}

export interface CandidateRow {
  url_hash: string;
  url: string;
  kind: CandidateKind;
  origin: string | null;
  status: CandidateStatus;
  score: number | null;
  created_at: string;
  scored_at: string | null;
}

export interface CandidateStats {
  pending: number;
  enqueued: number;
  rejected: number;
  total: number;
}

/**
 * url_candidates 队列读写：线3(搜索)与线2出口B(related_urls)是生产者，线4(打分)是消费者。
 * 通过 SQLite 解耦，各流水线独立进程。入库按 url_hash 幂等（重复候选不覆盖已有状态）。
 */
export class CandidateStore {
  private readonly insertStmt: Statement;
  private readonly markStmt: Statement;
  private readonly pendingStmt: Statement;

  constructor(private readonly db: DB) {
    this.insertStmt = db.prepare(
      `INSERT INTO url_candidates (url_hash, url, kind, origin, status, created_at)
       VALUES (@url_hash, @url, @kind, @origin, 'pending', @now)
       ON CONFLICT(url_hash) DO NOTHING`,
    );
    this.markStmt = db.prepare(
      `UPDATE url_candidates SET status = @status, score = @score, scored_at = @now WHERE url_hash = @url_hash`,
    );
    this.pendingStmt = db.prepare(
      `SELECT * FROM url_candidates WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`,
    );
  }

  /** 入队一批候选 URL，返回真正新增（此前不在表里）的条数。空 URL / 无法规范化的丢弃。 */
  add(inputs: CandidateInput[]): number {
    const now = new Date().toISOString();
    let added = 0;
    const tx = this.db.transaction((rows: CandidateInput[]) => {
      for (const c of rows) {
        const raw = (c.url ?? '').trim();
        if (!raw) continue;
        const norm = normalizeUrl(raw);
        if (!domainOf(norm)) continue; // 非 http(s)/无域名的丢弃
        const info = this.insertStmt.run({
          url_hash: urlHash(norm),
          url: raw,
          kind: c.kind,
          origin: c.origin ?? null,
          now,
        });
        if (info.changes > 0) added++;
      }
    });
    tx(inputs);
    return added;
  }

  /** 取 n 条待打分候选（FIFO）。 */
  pending(limit: number): CandidateRow[] {
    return this.pendingStmt.all(limit) as CandidateRow[];
  }

  /** 打分后落定：enqueued（已入 frontier）或 rejected（未达标）。 */
  mark(urlHashValue: string, status: 'enqueued' | 'rejected', score: number): void {
    this.markStmt.run({ url_hash: urlHashValue, status, score, now: new Date().toISOString() });
  }

  stats(): CandidateStats {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) c FROM url_candidates GROUP BY status')
      .all() as Array<{ status: CandidateStatus; c: number }>;
    const out: CandidateStats = { pending: 0, enqueued: 0, rejected: 0, total: 0 };
    for (const r of rows) {
      out[r.status] = r.c;
      out.total += r.c;
    }
    return out;
  }
}
