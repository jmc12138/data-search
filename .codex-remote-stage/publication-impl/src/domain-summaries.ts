import { completeDeepseekWebSearch, MODEL_FLASH, parseJsonLoose } from './llm.js';
import { BudgetExceededError } from './llm/budget.js';
import { stripFences } from './classification/prompt.js';
import { gatherEntityPageText, runPool } from './github/enrich.js';
import { DOMAINS } from './core/domains.js';
import { hiddenEntityClause } from './review/hidden.js';

import type { SqliteDatabase as DB } from './storage/database.js';

/**
 * 领域感知摘要：同一实体（软件/协议/硬件）在不同领域下各存一条摘要，
 * 说明「该实体在该领域中的具体用途/应用」。上下文 = 已抓页面正文 + flash 联网搜索。
 * 按 (entity_id, domain_id) 主键存 entity_domain_summaries，幂等、可断点续跑（onlyMissing）。
 */

const KIND_ZH: Record<string, string> = { software: '软件/代码', protocol: '协议', hardware: '硬件/设备' };
const DOMAIN_BY_ID = new Map(DOMAINS.map((d) => [d.domain_id, d] as const));

export interface EntityDomainSummary {
  purpose: string; // 一句话：该实体在该领域中的定位/作用
  summary: string; // 2-4 句中文：如何被使用、解决什么问题、常配套、有无网口
  sources: string[]; // 参考来源
}

const SYSTEM = `你是技术分析师。给定一个实体（软件/协议/硬件）及其所属领域，结合提供的网页正文，并联网搜索补充，用中文说明【该实体在该领域中的具体用途/应用/作用】。必须聚焦该实体自身所属领域的视角（不预设任何其它领域主题），不要泛泛而谈；若该实体与该领域关系薄弱，也如实说明。输出 JSON（不要解释、不要 markdown 代码块）：
{
  "purpose": "一句话：该实体在<领域>中的定位/作用",
  "summary": "2-4 句中文：它在该领域如何被使用、解决什么问题、常配套什么、是否带网口/网络接口；信息不足时结合常识补全并注明",
  "sources": ["参考来源 URL 或名称，没有则空数组"]
}`;

export async function summarizeEntityDomain(
  canonical: string,
  kind: string,
  domainId: string,
  pageText: string,
): Promise<EntityDomainSummary | null> {
  const dom = DOMAIN_BY_ID.get(domainId);
  const domLabel = dom ? `${dom.name_zh}（${dom.description}）` : domainId;
  const kindZh = KIND_ZH[kind] ?? kind;
  const ctx = pageText.trim()
    ? `已抓取的相关网页正文：\n${pageText.slice(0, 10000)}`
    : `（库中无相关页面正文，请以联网搜索与常识作答。）`;
  const user = `实体名：${canonical}\n类型：${kindZh}\n领域：${domLabel}\n\n${ctx}\n\n请结合上面正文并联网搜索，输出该实体在【${dom?.name_zh ?? domainId}】领域中的应用摘要 JSON。`;
  // 联网检索多轮消耗输出预算，给足 token 以留出最终 JSON 空间。
  const res = await completeDeepseekWebSearch(MODEL_FLASH, SYSTEM, [{ role: 'user', content: user }], 8192);
  if (!res.text.trim()) return null;
  const o = parseJsonLoose(stripFences(res.text)) as Record<string, unknown>;
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    purpose: typeof o.purpose === 'string' ? o.purpose : '',
    summary: typeof o.summary === 'string' ? o.summary : '',
    sources: arr(o.sources),
  };
}

export function ensureDomainSummaryTable(db: DB): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS entity_domain_summaries (
       entity_id    TEXT NOT NULL,
       domain_id    TEXT NOT NULL,
       canonical    TEXT,
       kind         TEXT,
       purpose      TEXT,
       summary_text TEXT,
       sources_json TEXT,
       model        TEXT,
       status       TEXT,   -- ok | error
       error        TEXT,
       fetched_at   TEXT,
       PRIMARY KEY (entity_id, domain_id)
     )`,
  );
}

export interface DomainPairRow {
  entity_id: string;
  domain_id: string;
  canonical: string;
  kind: string;
}

export function selectPairsToSummarize(
  db: DB,
  limit: number,
  onlyMissing: boolean,
  retryErrorsBefore = new Date().toISOString(),
): DomainPairRow[] {
  ensureDomainSummaryTable(db);
  const missing = onlyMissing
    ? `AND NOT EXISTS(SELECT 1 FROM entity_domain_summaries s
         WHERE s.entity_id=ed.entity_id AND s.domain_id=ed.domain_id
           AND (s.status='ok' OR COALESCE(s.fetched_at,'') >= @retry_before))`
    : '';
  const lim = limit > 0 ? 'LIMIT @limit' : '';
  const stmt = db.prepare(
    `SELECT ed.entity_id, ed.domain_id, e.canonical, e.kind
     FROM entity_domains ed JOIN entities e ON e.entity_id=ed.entity_id
     WHERE e.kind IN ('software','protocol','hardware') ${missing}
     ORDER BY e.mention_count DESC, e.entity_id ${lim}`,
  );
  return stmt.all({ retry_before: retryErrorsBefore, limit }) as DomainPairRow[];
}

/**
 * 每实体只取置信度最高的 1 个领域（“一实体一摘要”控成本），默认覆盖软件/协议/硬件。
 * onlyMissing 时排掉“该实体已有任一领域 ok 摘要”的实体（而非仅本领域），与看板回落“任一领域摘要”一致。
 * 从未生成过的按创建序优先；隐藏实体不消耗预算。
 */
export function selectTopDomainPairs(
  db: DB,
  limit: number,
  onlyMissing: boolean,
  retryErrorsBefore = new Date().toISOString(),
  kinds: string[] = ['software', 'protocol', 'hardware'],
): DomainPairRow[] {
  ensureDomainSummaryTable(db);
  const missing = onlyMissing
    ? `AND NOT EXISTS(SELECT 1 FROM entity_domain_summaries s
         WHERE s.entity_id=ed.entity_id
           AND (s.status='ok' OR COALESCE(s.fetched_at,'') >= @retry_before))`
    : '';
  const lim = limit > 0 ? 'LIMIT @limit' : '';
  const placeholders = kinds.map(() => '?').join(',');
  const stmt = db.prepare(
    `SELECT ed.entity_id, ed.domain_id, e.canonical, e.kind
     FROM entity_domains ed JOIN entities e ON e.entity_id=ed.entity_id
     WHERE e.kind IN (${placeholders})
       AND ed.confidence = (SELECT MAX(ed2.confidence) FROM entity_domains ed2 WHERE ed2.entity_id=ed.entity_id)
       ${missing}${hiddenEntityClause(db, 'e.entity_id')}
     GROUP BY ed.entity_id
     ORDER BY e.rowid ASC ${lim}`,
  );
  return stmt.all(...kinds, { retry_before: retryErrorsBefore, limit }) as DomainPairRow[];
}

/** 旧名兼容：仅硬件子集选择器。 */
export function selectHardwareTopDomainPairs(
  db: DB,
  limit: number,
  onlyMissing: boolean,
  retryErrorsBefore = new Date().toISOString(),
): DomainPairRow[] {
  return selectTopDomainPairs(db, limit, onlyMissing, retryErrorsBefore, ['hardware']);
}

export interface DomainSumStats {
  processed: number;
  ok: number;
  errors: number;
}

export async function runDomainSummarize(
  db: DB,
  opts: {
    limit: number;
    onlyMissing?: boolean;
    concurrency?: number;
    /** 自定义待摘要 (实体×领域) 选择器；缺省用 selectPairsToSummarize（全实体×全领域）。 */
    selectRows?: (db: DB, limit: number, onlyMissing: boolean, retryErrorsBefore?: string) => DomainPairRow[];
    retryErrorsBefore?: string;
    /** 返回 true 时在批间优雅停止（预算用尽等）。 */
    shouldStop?: () => boolean;
    onProgress?: (s: DomainSumStats, row: DomainPairRow) => void;
  },
): Promise<DomainSumStats> {
  ensureDomainSummaryTable(db);
  const select = opts.selectRows ?? selectPairsToSummarize;
  const rows = select(db, opts.limit, opts.onlyMissing ?? true, opts.retryErrorsBefore);
  const stats: DomainSumStats = { processed: 0, ok: 0, errors: 0 };
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const upsert = db.prepare(
    `INSERT INTO entity_domain_summaries
       (entity_id,domain_id,canonical,kind,purpose,summary_text,sources_json,model,status,error,fetched_at)
     VALUES (@entity_id,@domain_id,@canonical,@kind,@purpose,@summary_text,@sources_json,@model,@status,@error,@fetched_at)
     ON CONFLICT(entity_id,domain_id) DO UPDATE SET
       canonical=excluded.canonical, kind=excluded.kind, purpose=excluded.purpose,
       summary_text=excluded.summary_text, sources_json=excluded.sources_json, model=excluded.model,
       status=excluded.status, error=excluded.error, fetched_at=excluded.fetched_at`,
  );

  let stopped = false;
  const processRow = async (row: DomainPairRow): Promise<void> => {
    const base = {
      entity_id: row.entity_id,
      domain_id: row.domain_id,
      canonical: row.canonical,
      kind: row.kind,
      purpose: null as string | null,
      summary_text: null as string | null,
      sources_json: null as string | null,
      model: MODEL_FLASH,
      status: 'error',
      error: null as string | null,
      fetched_at: new Date().toISOString(),
    };
    try {
      const text = gatherEntityPageText(db, row.entity_id, row.canonical);
      const sum = await summarizeEntityDomain(row.canonical, row.kind, row.domain_id, text);
      if (!sum || !sum.summary.trim()) {
        base.error = 'summary_empty';
        stats.errors++;
      } else {
        base.purpose = sum.purpose;
        base.summary_text = sum.summary;
        base.sources_json = JSON.stringify(sum.sources);
        base.status = 'ok';
        stats.ok++;
      }
      upsert.run(base);
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e;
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
    opts.onProgress?.(stats, row);
  });
  return stats;
}

export interface DomainSumRow {
  canonical: string;
  domainId: string;
  nameZh: string | null;
  purpose: string | null;
  summary: string | null;
  sources: string | null;
  status: string | null;
  fetchedAt: string | null;
}

const DS_SELECT = `SELECT s.canonical, s.domain_id AS domainId, d.name_zh AS nameZh,
     s.purpose, s.summary_text AS summary, s.sources_json AS sources, s.status, s.fetched_at AS fetchedAt
   FROM entity_domain_summaries s
   JOIN entities e ON e.entity_id=s.entity_id
   LEFT JOIN domains d ON d.domain_id=s.domain_id`;

/**
 * 看板取某实体在「当前选中领域」下的摘要：
 *  - 选了一级领域：优先精确匹配该领域，其次其子领域；
 *  - 未选领域(all)：回退到该实体任一领域摘要（最近生成）。
 */
export function domainSummaryGet(db: DB, canonical: string, domain: string | undefined): DomainSumRow | null {
  ensureDomainSummaryTable(db);
  const d = (domain ?? '').trim();
  if (d && d !== 'all') {
    const row = db
      .prepare(
        `${DS_SELECT}
         WHERE e.canonical=? AND s.status='ok'
           AND (s.domain_id=? OR s.domain_id IN (SELECT domain_id FROM domains WHERE parent_id=?))
         ORDER BY (s.domain_id=?) DESC, s.fetched_at DESC LIMIT 1`,
      )
      .get(canonical, d, d, d);
    if (row) return row as DomainSumRow;
  }
  const any = db
    .prepare(`${DS_SELECT} WHERE e.canonical=? AND s.status='ok' ORDER BY s.fetched_at DESC LIMIT 1`)
    .get(canonical);
  return (any as DomainSumRow | undefined) ?? null;
}

export function domainSummaryStats(db: DB): { total: number; ok: number } {
  ensureDomainSummaryTable(db);
  const total = (db.prepare('SELECT COUNT(*) c FROM entity_domain_summaries').get() as { c: number }).c;
  const ok = (db.prepare("SELECT COUNT(*) c FROM entity_domain_summaries WHERE status='ok'").get() as { c: number }).c;
  return { total, ok };
}

/** 批量取多个 canonical 的领域摘要（与 domainSummaryGet 同一领域偏好逻辑），返回 canonical → row 映射。 */
export function domainSummaryBatchGet(db: DB, canonicals: string[], domain: string | undefined): Map<string, DomainSumRow | null> {
  ensureDomainSummaryTable(db);
  const result = new Map<string, DomainSumRow | null>();
  for (const c of canonicals) result.set(c, null);
  if (!canonicals.length) return result;
  const placeholders = canonicals.map(() => '?').join(',');
  const allRows = db.prepare(
    `${DS_SELECT} WHERE e.canonical IN (${placeholders}) AND s.status='ok' ORDER BY s.fetched_at DESC`,
  ).all(...canonicals) as DomainSumRow[];
  const d = (domain ?? '').trim();
  const grouped = new Map<string, DomainSumRow[]>();
  for (const r of allRows) {
    let arr = grouped.get(r.canonical);
    if (!arr) { arr = []; grouped.set(r.canonical, arr); }
    arr.push(r);
  }
  for (const [canonical, rows] of grouped) {
    if (!d || d === 'all') {
      result.set(canonical, rows[0] ?? null);
    } else {
      const exact = rows.find((r) => r.domainId === d);
      if (exact) { result.set(canonical, exact); continue; }
      const child = rows.find((r) => r.domainId !== d);
      if (child) { result.set(canonical, child); continue; }
      result.set(canonical, rows[0] ?? null);
    }
  }
  return result;
}
