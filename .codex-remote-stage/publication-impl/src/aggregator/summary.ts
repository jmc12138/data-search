import { completeDeepseek, MODEL_FLASH, parseJsonLoose } from '../llm.js';
import { BudgetExceededError } from '../llm/budget.js';
import { stripFences } from '../classification/prompt.js';
import { runPool } from '../github/enrich.js';

import type { SqliteDatabase as DB } from '../storage/database.js';

/** 聚合站摘要（flash 从该站已抓页面正文提炼，供检索/展示）。 */
export interface AggregatorSummaryData {
  purpose: string; // 一句话：这是个什么聚合站
  aggType: string; // receiver_list|map|directory|forum|其他
  lists_software: string[]; // 主要聚合哪些软件的实例
  coverage: string[]; // 覆盖范围/地区/规模等特征
  summary: string; // 2-4 句中文摘要
}

const AGG_SYSTEM = `你是技术分析师。给你一个"聚合站"（列出大量接收机/实例/软件的目录、地图、列表或论坛）的域名与其网页正文，请客观提炼该站信息（不预设任何领域主题），输出 JSON（不要解释、不要 markdown 代码块）：
{
  "purpose": "一句话说明这个聚合站是做什么的",
  "agg_type": "receiver_list|map|directory|forum|其他",
  "lists_software": ["主要聚合哪些软件/接收机的实例，如 KiwiSDR、WebSDR、OpenWebRX，没有则空数组"],
  "coverage": ["覆盖范围/规模/地区特征，如 全球、数百台接收机、欧洲为主，没有则空数组"],
  "summary": "2-4 句中文摘要，突出这是什么站、聚合了什么、规模/覆盖，便于后续检索；信息不足时结合常识补全并如实说明"
}`;

export async function summarizeAggregator(domain: string, pageText: string): Promise<AggregatorSummaryData | null> {
  const userContent = pageText.trim()
    ? `聚合站域名：${domain}\n\n网页正文：\n${pageText.slice(0, 12000)}`
    : `聚合站域名：${domain}\n\n（库中无相关页面正文，请基于你对该站/域名的知识作答。）`;
  const res = await completeDeepseek(MODEL_FLASH, AGG_SYSTEM, [{ role: 'user', content: userContent }], 2048);
  if (!res.text.trim()) return null;
  const o = parseJsonLoose(stripFences(res.text)) as Record<string, unknown>;
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    purpose: typeof o.purpose === 'string' ? o.purpose : '',
    aggType: typeof o.agg_type === 'string' ? o.agg_type : '其他',
    lists_software: arr(o.lists_software),
    coverage: arr(o.coverage),
    summary: typeof o.summary === 'string' ? o.summary : '',
  };
}

export function ensureAggregatorSummaryTable(db: DB): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS aggregator_summaries (
       url_hash          TEXT PRIMARY KEY,
       url               TEXT,
       domain            TEXT,
       purpose           TEXT,
       agg_type          TEXT,
       lists_software_json TEXT,
       coverage_json     TEXT,
       summary_text      TEXT,
       status            TEXT,     -- ok | error
       error             TEXT,
       fetched_at        TEXT
     )`,
  );
}

/** 聚合站页面正文：优先本页正文，不足则取同域其它已抓页面补充。 */
export function gatherAggregatorPageText(db: DB, urlHash: string, domain: string, maxChars = 10000): string {
  const own = db
    .prepare(`SELECT title, text FROM pages WHERE url_hash=? AND status='ok'`)
    .get(urlHash) as { title: string | null; text: string | null } | undefined;
  const parts: string[] = [];
  let total = 0;
  const push = (title: string | null, text: string | null): void => {
    const t = (text ?? '').trim();
    if (!t) return;
    const seg = `【${title ?? domain}】\n${t.slice(0, 5000)}`;
    if (total + seg.length > maxChars) return;
    parts.push(seg);
    total += seg.length;
  };
  if (own) push(own.title, own.text);
  if (total < 400 && domain) {
    const more = db
      .prepare(
        `SELECT title, text FROM pages
         WHERE domain=? AND status='ok' AND text_len>200 AND url_hash<>?
         ORDER BY text_len DESC LIMIT 3`,
      )
      .all(domain, urlHash) as Array<{ title: string | null; text: string | null }>;
    for (const r of more) push(r.title, r.text);
  }
  return parts.join('\n\n');
}

export interface AggEnrichRow {
  url_hash: string;
  url: string | null;
  domain: string | null;
}

/** 去重后的聚合站清单（同域同 URL 取代表页），供逐条摘要。 */
export function selectAggregatorsToSummarize(db: DB, limit: number, onlyMissing: boolean): AggEnrichRow[] {
  ensureAggregatorSummaryTable(db);
  const missing = onlyMissing
    ? `AND a.url_hash NOT IN (SELECT url_hash FROM aggregator_summaries WHERE status='ok')`
    : '';
  return db
    .prepare(
      `SELECT a.url_hash, a.url, a.domain
       FROM aggregators a
       WHERE 1=1 ${missing}
       ORDER BY a.listed_count DESC, a.updated_at DESC
       LIMIT ?`,
    )
    .all(limit) as AggEnrichRow[];
}

export interface AggStats {
  processed: number;
  ok: number;
  errors: number;
}

export async function runAggregatorSummarize(
  db: DB,
  opts: {
    limit: number;
    onlyMissing?: boolean;
    concurrency?: number;
    /** 返回 true 时在批间优雅停止（预算用尽等）。 */
    shouldStop?: () => boolean;
    onProgress?: (s: AggStats) => void;
  },
): Promise<AggStats> {
  ensureAggregatorSummaryTable(db);
  const rows = selectAggregatorsToSummarize(db, opts.limit, opts.onlyMissing ?? true);
  const stats: AggStats = { processed: 0, ok: 0, errors: 0 };
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const upsert = db.prepare(
    `INSERT INTO aggregator_summaries
       (url_hash,url,domain,purpose,agg_type,lists_software_json,coverage_json,summary_text,status,error,fetched_at)
     VALUES (@url_hash,@url,@domain,@purpose,@agg_type,@lists_software_json,@coverage_json,@summary_text,@status,@error,@fetched_at)
     ON CONFLICT(url_hash) DO UPDATE SET
       url=excluded.url, domain=excluded.domain, purpose=excluded.purpose, agg_type=excluded.agg_type,
       lists_software_json=excluded.lists_software_json, coverage_json=excluded.coverage_json,
       summary_text=excluded.summary_text, status=excluded.status, error=excluded.error, fetched_at=excluded.fetched_at`,
  );

  const processRow = async (row: AggEnrichRow): Promise<void> => {
    const base = {
      url_hash: row.url_hash,
      url: row.url,
      domain: row.domain,
      purpose: null as string | null,
      agg_type: null as string | null,
      lists_software_json: null as string | null,
      coverage_json: null as string | null,
      summary_text: null as string | null,
      status: 'error',
      error: null as string | null,
      fetched_at: new Date().toISOString(),
    };
    try {
      const label = row.domain ?? row.url ?? row.url_hash;
      const text = gatherAggregatorPageText(db, row.url_hash, row.domain ?? '');
      const sum = await summarizeAggregator(label, text);
      if (!sum || !sum.summary.trim()) {
        base.error = 'summary_empty';
        stats.errors++;
      } else {
        base.purpose = sum.purpose;
        base.agg_type = sum.aggType;
        base.lists_software_json = JSON.stringify(sum.lists_software);
        base.coverage_json = JSON.stringify(sum.coverage);
        base.summary_text = sum.summary;
        base.status = 'ok';
        stats.ok++;
      }
      upsert.run(base);
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e;
      base.status = 'error';
      base.error = (e as Error).message.slice(0, 200);
      stats.errors++;
      try {
        upsert.run(base);
      } catch {
        /* ignore */
      }
    }
  };

  let stopped = false;
  await runPool(rows, concurrency, async (row) => {
    if (stopped) return;
    if (opts.shouldStop?.()) {
      stopped = true;
      return;
    }
    try {
      await processRow(row);
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        stopped = true;
        return;
      }
      throw error;
    }
    stats.processed++;
    opts.onProgress?.(stats);
  });
  return stats;
}

export function aggregatorSummaryStats(db: DB): { total: number; ok: number } {
  ensureAggregatorSummaryTable(db);
  const total = (db.prepare('SELECT COUNT(*) c FROM aggregator_summaries').get() as { c: number }).c;
  const ok = (db.prepare("SELECT COUNT(*) c FROM aggregator_summaries WHERE status='ok'").get() as { c: number }).c;
  return { total, ok };
}

export interface AggSummaryRow {
  urlHash: string;
  url: string | null;
  domain: string | null;
  purpose: string | null;
  aggType: string | null;
  listsSoftware: string | null;
  coverage: string | null;
  summary: string | null;
  status: string | null;
  fetchedAt: string | null;
}

const AGG_ROW_SELECT = `SELECT url_hash AS urlHash, url, domain, purpose, agg_type AS aggType,
            lists_software_json AS listsSoftware, coverage_json AS coverage,
            summary_text AS summary, status, fetched_at AS fetchedAt
     FROM aggregator_summaries`;

/** 单条聚合站摘要（看板展开行按需加载），按 url 匹配。 */
export function aggregatorGet(db: DB, url: string): AggSummaryRow | null {
  ensureAggregatorSummaryTable(db);
  const row = db.prepare(`${AGG_ROW_SELECT} WHERE url=? ORDER BY (status='ok') DESC LIMIT 1`).get(url);
  return (row as AggSummaryRow | undefined) ?? null;
}
