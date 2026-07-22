import Database from 'better-sqlite3';

type DB = InstanceType<typeof Database>;
type Statement = ReturnType<DB['prepare']>;

export type KeywordStatus = 'pending' | 'done' | 'skipped';

export interface KeywordInput {
  keyword: string;
  originEntity?: string | null;
}

export interface KeywordRow {
  keyword_norm: string;
  keyword: string;
  origin_entity: string | null;
  status: KeywordStatus;
  result_count: number;
  pages_fetched: number;
  created_at: string;
  searched_at: string | null;
}

export interface KeywordStats {
  pending: number;
  done: number;
  skipped: number;
  total: number;
}

/** 关键词归一：折叠空白 + 小写，作为去重键（已知关键词不重复搜）。 */
export function normalizeKeyword(kw: string): string {
  return kw.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * search_keywords 队列读写：线2出口A(发现新实体) 生产，线3(search-expand) 消费。
 * 按归一化键幂等，已存在的关键词不重复入队。
 */
export class KeywordStore {
  private readonly insertStmt: Statement;
  private readonly markStmt: Statement;
  private readonly pendingStmt: Statement;

  constructor(private readonly db: DB) {
    this.insertStmt = db.prepare(
      `INSERT INTO search_keywords (keyword_norm, keyword, origin_entity, status, created_at)
       VALUES (@keyword_norm, @keyword, @origin_entity, 'pending', @now)
       ON CONFLICT(keyword_norm) DO NOTHING`,
    );
    this.markStmt = db.prepare(
      `UPDATE search_keywords SET status = @status, result_count = @result_count,
              pages_fetched = MAX(pages_fetched, @pages_fetched), searched_at = @now
       WHERE keyword_norm = @keyword_norm`,
    );
    this.pendingStmt = db.prepare(
      `SELECT * FROM search_keywords WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`,
    );
  }

  /** 入队一批关键词，返回真正新增（此前未见过）的条数。空关键词丢弃。 */
  add(inputs: KeywordInput[]): number {
    const now = new Date().toISOString();
    let added = 0;
    const tx = this.db.transaction((rows: KeywordInput[]) => {
      for (const k of rows) {
        const kw = (k.keyword ?? '').trim();
        if (!kw) continue;
        const norm = normalizeKeyword(kw);
        if (!norm) continue;
        const info = this.insertStmt.run({
          keyword_norm: norm,
          keyword: kw,
          origin_entity: k.originEntity ?? null,
          now,
        });
        if (info.changes > 0) added++;
      }
    });
    tx(inputs);
    return added;
  }

  pending(limit: number): KeywordRow[] {
    return this.pendingStmt.all(limit) as KeywordRow[];
  }

  mark(keywordNorm: string, status: 'done' | 'skipped', resultCount = 0, pagesFetched = 0): void {
    this.markStmt.run({
      keyword_norm: keywordNorm,
      status,
      result_count: resultCount,
      pages_fetched: pagesFetched,
      now: new Date().toISOString(),
    });
  }

  stats(): KeywordStats {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) c FROM search_keywords GROUP BY status')
      .all() as Array<{ status: KeywordStatus; c: number }>;
    const out: KeywordStats = { pending: 0, done: 0, skipped: 0, total: 0 };
    for (const r of rows) {
      out[r.status] = r.c;
      out.total += r.c;
    }
    return out;
  }
}
