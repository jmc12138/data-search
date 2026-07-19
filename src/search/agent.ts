import type Database from 'better-sqlite3';
import { completeDeepseek, completeDeepseekStream, MODEL_FLASH, parseJsonLoose } from '../llm.js';
import { stripFences } from '../classification/prompt.js';
import { keywordSearch, vectorSearch, type SearchHit } from './store.js';
import { githubGet } from '../github/enrich.js';
import { protocolGet } from '../protocol/summary.js';
import { aggregatorGet } from '../aggregator/summary.js';

type DB = InstanceType<typeof Database>;

export interface AgenticGroups {
  software: SearchHit[];
  protocol: SearchHit[];
  asset: SearchHit[];
  aggregator: SearchHit[];
}

export interface AgenticResult {
  answer: string;
  subQueries: string[];
  hits: SearchHit[];
  groups: AgenticGroups;
  costNote: string;
}

/** 检索结果（用于结果表 + AI 参考上下文，不含 LLM 作答）。 */
export interface RetrieveResult {
  subQueries: string[];
  hits: SearchHit[]; // 去重后按分排序，供前端结果表分页展示
  groups: AgenticGroups;
}

const DECOMP_SYSTEM = `你是 SDR/无线电/频谱资产知识库的检索规划器。用户给一个自然语言问题，你要把它拆成 2-5 个更利于全文/语义检索的子查询（中英文关键词混合，覆盖协议名、软件名、厂商、地点、端口等要素）。只输出 JSON：{"sub_queries":["...","..."]}，不要解释。`;

const ANSWER_SYSTEM = `你是 SDR/无线电资产知识库助手。根据"检索到的条目"回答用户问题：
- 只依据给出的条目作答，不要编造；条目不足以回答就直说"库中信息有限"。
- 用简洁中文，先给结论，再按需要列要点；条目均为库中提炼的结构化数据（软件/协议/资产/聚合站）。
- 引用具体条目时用 [编号] 标注（对应下面条目前的序号）。
- 涉及资产/在线状态时提醒"为模型抽取值、非主动探活"。`;

/** 合并关键词+向量命中，按 ref 去重（关键词分与向量分各自归一后取较大值）。 */
function mergeHits(lists: SearchHit[][], limit: number): SearchHit[] {
  const byRef = new Map<string, SearchHit>();
  for (const list of lists) {
    for (const h of list) {
      const key = h.kind + '\u0000' + h.ref;
      const ex = byRef.get(key);
      if (!ex || h.score > ex.score) byRef.set(key, ex ? { ...ex, score: Math.max(ex.score, h.score) } : h);
    }
  }
  return [...byRef.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** 同类同名去重：实体行与摘要行（ghsum:/aggsum:/protosum:）标题相同的只保留分最高一条。 */
function dedupHits(hits: SearchHit[]): SearchHit[] {
  const best = new Map<string, SearchHit>();
  for (const h of hits) {
    const key = h.kind + '\u0000' + (h.title || h.url || h.ref).trim().toLowerCase();
    const ex = best.get(key);
    if (!ex || h.score > ex.score) best.set(key, h);
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

/** 按类型分组（协议/软件/资产/聚合站）。入参应已去重。 */
function groupHits(hits: SearchHit[]): AgenticGroups {
  const groups: AgenticGroups = { software: [], protocol: [], asset: [], aggregator: [] };
  for (const h of hits) {
    const g = h.kind as keyof AgenticGroups;
    if (groups[g]) groups[g].push(h);
  }
  return groups;
}

/** 混合检索：关键词(FTS5) + 向量(BGE) 各取一批后融合。 */
export async function hybridSearch(db: DB, q: string, kind: string, limit: number): Promise<SearchHit[]> {
  const kw = keywordSearch(db, q, kind, limit);
  let vec: SearchHit[] = [];
  try {
    vec = await vectorSearch(db, q, kind, limit);
  } catch {
    /* 向量不可用则只用关键词 */
  }
  return mergeHits([kw, vec], limit);
}

/** LLM 把问题拆成多个子查询（失败则回退原问题）。 */
async function decompose(question: string): Promise<string[]> {
  try {
    const dec = await completeDeepseek(MODEL_FLASH, DECOMP_SYSTEM, [{ role: 'user', content: question }], 1024);
    const obj = parseJsonLoose(stripFences(dec.text)) as { sub_queries?: unknown };
    if (Array.isArray(obj.sub_queries)) {
      const qs = obj.sub_queries.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (qs.length) return qs.slice(0, 5);
    }
  } catch {
    /* 拆解失败则直接用原问题检索 */
  }
  return [question];
}

/** 检索（拆子查询 → 混合召回 → 融合 → 去重 → 分组），不含 LLM 作答。 */
export async function retrieveForSearch(db: DB, question: string, kind: string, limit: number): Promise<RetrieveResult> {
  const subQueries = await decompose(question);
  const perQ = Math.max(6, Math.ceil((limit * 2) / subQueries.length));
  const lists = await Promise.all(subQueries.map((q) => hybridSearch(db, q, kind, perQ)));
  const merged = mergeHits(lists, Math.max(limit, 60));
  const hits = dedupHits(merged).slice(0, limit);
  return { subQueries, hits, groups: groupHits(hits) };
}

function buildContext(hits: SearchHit[]): string {
  return hits
    .map((h, i) => `[${i + 1}] (${h.kind}) ${h.title}\n${(h.body ?? '').slice(0, 500)}${h.url ? '\nURL: ' + h.url : ''}`)
    .join('\n\n');
}

const ANSWER_MAX_TOKENS = 2048;

/** 流式作答：把命中条目喂给 LLM，逐块回调 onDelta；返回完整答案。 */
export async function answerStream(
  question: string,
  hits: SearchHit[],
  onDelta: (t: string) => void,
): Promise<string> {
  if (!hits.length) return '库中没有检索到与该问题相关的条目。可尝试换个说法，或补充数据后重建索引。';
  const user = `用户问题：${question}\n\n检索到的条目：\n${buildContext(hits)}\n\n请作答。`;
  try {
    const r = await completeDeepseekStream(MODEL_FLASH, ANSWER_SYSTEM, [{ role: 'user', content: user }], ANSWER_MAX_TOKENS, onDelta);
    return r.text.trim();
  } catch {
    // 流式失败：回退非流式，一次性给出全文。
    const r = await completeDeepseek(MODEL_FLASH, ANSWER_SYSTEM, [{ role: 'user', content: user }], ANSWER_MAX_TOKENS);
    const text = r.text.trim();
    if (text) onDelta(text);
    return text;
  }
}

/** agentic 检索：LLM 拆子查询 → 混合召回 → LLM 依据条目综合作答（带引用，非流式，保留给 mode=agentic）。 */
export async function agenticSearch(db: DB, question: string, kind: string, limit: number): Promise<AgenticResult> {
  const { subQueries, hits, groups } = await retrieveForSearch(db, question, kind, limit);
  if (!hits.length) {
    return {
      answer: '库中没有检索到与该问题相关的条目。可尝试换个说法，或补充数据后重建索引。',
      subQueries,
      hits,
      groups,
      costNote: '',
    };
  }
  let answer = '';
  try {
    const ans = await completeDeepseek(
      MODEL_FLASH,
      ANSWER_SYSTEM,
      [{ role: 'user', content: `用户问题：${question}\n\n检索到的条目：\n${buildContext(hits)}\n\n请作答。` }],
      ANSWER_MAX_TOKENS,
    );
    answer = ans.text.trim();
  } catch (e) {
    answer = `（生成回答失败：${(e as Error).message}）以下是检索到的相关条目。`;
  }
  return { answer, subQueries, hits, groups, costNote: `${subQueries.length} 个子查询 · ${hits.length} 条命中` };
}

/** 导出条目：一条检索命中 + 其在库中的全部字段。 */
export interface SearchExportItem {
  kind: SearchHit['kind'];
  title: string;
  url: string | null;
  score: number;
  entity: Record<string, unknown> | null;
  summary: Record<string, unknown> | null;
  instance: Record<string, unknown> | null;
}

function entityRow(db: DB, kind: 'software' | 'protocol', canonical: string): Record<string, unknown> | null {
  const r = db.prepare(`SELECT * FROM entities WHERE kind=? AND canonical=? LIMIT 1`).get(kind, canonical);
  return (r as Record<string, unknown> | undefined) ?? null;
}

/** 为检索命中补全库内全部字段（供前端「下载 JSON」）。 */
export function buildSearchExport(db: DB, hits: SearchHit[]): SearchExportItem[] {
  return hits.map((h) => {
    const item: SearchExportItem = { kind: h.kind, title: h.title, url: h.url, score: h.score, entity: null, summary: null, instance: null };
    try {
      if (h.kind === 'software') {
        item.entity = entityRow(db, 'software', h.title);
        item.summary = (githubGet(db, h.title) as unknown as Record<string, unknown>) ?? null;
      } else if (h.kind === 'protocol') {
        item.entity = entityRow(db, 'protocol', h.title);
        item.summary = (protocolGet(db, h.title) as unknown as Record<string, unknown>) ?? null;
      } else if (h.kind === 'aggregator') {
        if (h.url) item.summary = (aggregatorGet(db, h.url) as unknown as Record<string, unknown>) ?? null;
        const agg = db.prepare(`SELECT * FROM aggregators WHERE url=? LIMIT 1`).get(h.url ?? '');
        item.entity = (agg as Record<string, unknown> | undefined) ?? null;
      } else if (h.kind === 'asset') {
        const ref = h.ref.replace(/^[a-z]+:/, '');
        const inst = db.prepare(`SELECT * FROM asset_instances WHERE instance_id=? LIMIT 1`).get(ref);
        item.instance = (inst as Record<string, unknown> | undefined) ?? null;
      }
    } catch {
      /* 某表缺失/查询失败时该条只保留基础字段 */
    }
    return item;
  });
}
