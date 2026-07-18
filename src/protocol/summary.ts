import type Database from 'better-sqlite3';
import { completeDeepseek, MODEL_FLASH, parseJsonLoose } from '../llm.js';
import { stripFences } from '../classification/prompt.js';
import { gatherEntityPageText, runPool } from '../github/enrich.js';

type DB = InstanceType<typeof Database>;

/** 协议摘要（flash 从已抓相关页面正文提炼，供检索/展示）。 */
export interface ProtocolSummary {
  purpose: string; // 一句话：这是什么协议
  category: string; // 数字语音/数据链/遥测/定位/图像/时频/其他
  bands: string[]; // 常见频段/频率
  uses: string[]; // 典型用途/应用
  related_software: string[]; // 常见收发/解码软件
  summary: string; // 2-4 句中文摘要
}

const PROTOCOL_SYSTEM = `你是无线电/SDR 协议专家。根据一个协议名及其在若干网页中的相关正文，提炼该协议的信息，输出 JSON（不要解释、不要 markdown 代码块）：
{
  "purpose": "一句话说明这个协议是做什么的",
  "category": "数字语音|数据链|遥测|定位|图像|时频|其他",
  "bands": ["常见频段/频率，如 1090MHz、HF，没有则空数组"],
  "uses": ["典型用途/应用场景，如 航空监视、船舶定位"],
  "related_software": ["常用于收发/解码该协议的软件，如 dump1090、WSJT-X，没有则空数组"],
  "summary": "2-4 句中文摘要，突出用途、频段、常配套软件，便于后续检索；信息不足时结合常识补全并如实说明"
}`;

export async function summarizeProtocol(name: string, pageText: string): Promise<ProtocolSummary | null> {
  const userContent = pageText.trim()
    ? `协议名：${name}\n\n相关网页正文：\n${pageText.slice(0, 12000)}`
    : `协议名：${name}\n\n（库中无相关页面正文，请基于你对该无线电/数据协议的知识作答。）`;
  const res = await completeDeepseek(MODEL_FLASH, PROTOCOL_SYSTEM, [{ role: 'user', content: userContent }], 2048);
  if (!res.text.trim()) return null;
  const o = parseJsonLoose(stripFences(res.text)) as Record<string, unknown>;
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    purpose: typeof o.purpose === 'string' ? o.purpose : '',
    category: typeof o.category === 'string' ? o.category : '其他',
    bands: arr(o.bands),
    uses: arr(o.uses),
    related_software: arr(o.related_software),
    summary: typeof o.summary === 'string' ? o.summary : '',
  };
}

export function ensureProtocolTable(db: DB): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS protocol_summaries (
       entity_id            TEXT PRIMARY KEY,
       canonical            TEXT,
       purpose              TEXT,
       category             TEXT,
       bands_json           TEXT,
       uses_json            TEXT,
       related_software_json TEXT,
       summary_text         TEXT,
       status               TEXT,     -- ok | error
       error                TEXT,
       fetched_at           TEXT
     )`,
  );
}

export interface ProtoEnrichRow {
  entity_id: string;
  canonical: string;
}

export function selectProtocolsToSummarize(db: DB, limit: number, onlyMissing: boolean): ProtoEnrichRow[] {
  ensureProtocolTable(db);
  const missing = onlyMissing
    ? `AND e.entity_id NOT IN (SELECT entity_id FROM protocol_summaries WHERE status='ok')`
    : '';
  return db
    .prepare(
      `SELECT e.entity_id, e.canonical
       FROM entities e
       WHERE e.kind='protocol' ${missing}
       ORDER BY e.mention_count DESC
       LIMIT ?`,
    )
    .all(limit) as ProtoEnrichRow[];
}

export interface ProtoStats {
  processed: number;
  ok: number;
  errors: number;
}

export async function runProtocolSummarize(
  db: DB,
  opts: { limit: number; onlyMissing?: boolean; concurrency?: number; onProgress?: (s: ProtoStats) => void },
): Promise<ProtoStats> {
  ensureProtocolTable(db);
  const rows = selectProtocolsToSummarize(db, opts.limit, opts.onlyMissing ?? true);
  const stats: ProtoStats = { processed: 0, ok: 0, errors: 0 };
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const upsert = db.prepare(
    `INSERT INTO protocol_summaries
       (entity_id,canonical,purpose,category,bands_json,uses_json,related_software_json,summary_text,status,error,fetched_at)
     VALUES (@entity_id,@canonical,@purpose,@category,@bands_json,@uses_json,@related_software_json,@summary_text,@status,@error,@fetched_at)
     ON CONFLICT(entity_id) DO UPDATE SET
       canonical=excluded.canonical, purpose=excluded.purpose, category=excluded.category,
       bands_json=excluded.bands_json, uses_json=excluded.uses_json,
       related_software_json=excluded.related_software_json, summary_text=excluded.summary_text,
       status=excluded.status, error=excluded.error, fetched_at=excluded.fetched_at`,
  );

  const processRow = async (row: ProtoEnrichRow): Promise<void> => {
    const base = {
      entity_id: row.entity_id,
      canonical: row.canonical,
      purpose: null as string | null,
      category: null as string | null,
      bands_json: null as string | null,
      uses_json: null as string | null,
      related_software_json: null as string | null,
      summary_text: null as string | null,
      status: 'error',
      error: null as string | null,
      fetched_at: new Date().toISOString(),
    };
    try {
      const text = gatherEntityPageText(db, row.entity_id, row.canonical);
      const sum = await summarizeProtocol(row.canonical, text);
      if (!sum || !sum.summary.trim()) {
        base.error = 'summary_empty';
        stats.errors++;
      } else {
        base.purpose = sum.purpose;
        base.category = sum.category;
        base.bands_json = JSON.stringify(sum.bands);
        base.uses_json = JSON.stringify(sum.uses);
        base.related_software_json = JSON.stringify(sum.related_software);
        base.summary_text = sum.summary;
        base.status = 'ok';
        stats.ok++;
      }
      upsert.run(base);
    } catch (e) {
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

  await runPool(rows, concurrency, async (row) => {
    await processRow(row);
    stats.processed++;
    opts.onProgress?.(stats);
  });
  return stats;
}

export function protocolStats(db: DB): { total: number; ok: number } {
  ensureProtocolTable(db);
  const total = (db.prepare('SELECT COUNT(*) c FROM protocol_summaries').get() as { c: number }).c;
  const ok = (db.prepare("SELECT COUNT(*) c FROM protocol_summaries WHERE status='ok'").get() as { c: number }).c;
  return { total, ok };
}

export interface ProtoRow {
  canonical: string;
  purpose: string | null;
  category: string | null;
  bands: string | null;
  uses: string | null;
  relatedSoftware: string | null;
  summary: string | null;
  status: string | null;
  fetchedAt: string | null;
}

const PROTO_ROW_SELECT = `SELECT canonical, purpose, category, bands_json AS bands, uses_json AS uses,
            related_software_json AS relatedSoftware, summary_text AS summary, status, fetched_at AS fetchedAt
     FROM protocol_summaries`;

export function protocolList(db: DB, limit: number): ProtoRow[] {
  ensureProtocolTable(db);
  const lim = limit > 0 ? ' LIMIT ?' : '';
  const stmt = db.prepare(`${PROTO_ROW_SELECT} ORDER BY (status='ok') DESC, fetched_at DESC${lim}`);
  return (lim ? stmt.all(limit) : stmt.all()) as ProtoRow[];
}

/** 单条协议摘要（看板展开行按需加载）。 */
export function protocolGet(db: DB, canonical: string): ProtoRow | null {
  ensureProtocolTable(db);
  const row = db.prepare(`${PROTO_ROW_SELECT} WHERE canonical=? ORDER BY (status='ok') DESC LIMIT 1`).get(canonical);
  return (row as ProtoRow | undefined) ?? null;
}
