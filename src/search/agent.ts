import type Database from 'better-sqlite3';
import { completeDeepseek, MODEL_FLASH, parseJsonLoose } from '../llm.js';
import { stripFences } from '../classification/prompt.js';
import { keywordSearch, vectorSearch, type SearchHit } from './store.js';

type DB = InstanceType<typeof Database>;

export interface AgenticResult {
  answer: string;
  subQueries: string[];
  hits: SearchHit[];
  costNote: string;
}

const DECOMP_SYSTEM = `你是 SDR/无线电/频谱资产知识库的检索规划器。用户给一个自然语言问题，你要把它拆成 2-5 个更利于全文/语义检索的子查询（中英文关键词混合，覆盖协议名、软件名、厂商、地点、端口等要素）。只输出 JSON：{"sub_queries":["...","..."]}，不要解释。`;

const ANSWER_SYSTEM = `你是 SDR/无线电资产知识库助手。根据"检索到的条目"回答用户问题：
- 只依据给出的条目作答，不要编造；条目不足以回答就直说"库中信息有限"。
- 用简洁中文，先给结论，再按需要列要点。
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

/** agentic 检索：LLM 拆子查询 → 混合召回 → LLM 依据条目综合作答（带引用）。 */
export async function agenticSearch(db: DB, question: string, kind: string, limit: number): Promise<AgenticResult> {
  let subQueries: string[] = [question];
  try {
    const dec = await completeDeepseek(MODEL_FLASH, DECOMP_SYSTEM, [{ role: 'user', content: question }], 1024);
    const obj = parseJsonLoose(stripFences(dec.text)) as { sub_queries?: unknown };
    if (Array.isArray(obj.sub_queries)) {
      const qs = obj.sub_queries.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (qs.length) subQueries = qs.slice(0, 5);
    }
  } catch {
    /* 拆解失败则直接用原问题检索 */
  }

  const perQ = Math.max(6, Math.ceil((limit * 2) / subQueries.length));
  const lists = await Promise.all(subQueries.map((q) => hybridSearch(db, q, kind, perQ)));
  const hits = mergeHits(lists, limit);

  if (!hits.length) {
    return { answer: '库中没有检索到与该问题相关的条目。可尝试换个说法，或先用「爬取」页补充数据。', subQueries, hits, costNote: '' };
  }

  const context = hits
    .map((h, i) => `[${i + 1}] (${h.kind}) ${h.title}\n${(h.body ?? '').slice(0, 500)}${h.url ? '\nURL: ' + h.url : ''}`)
    .join('\n\n');
  let answer = '';
  try {
    const ans = await completeDeepseek(
      MODEL_FLASH,
      ANSWER_SYSTEM,
      [{ role: 'user', content: `用户问题：${question}\n\n检索到的条目：\n${context}\n\n请作答。` }],
      2048,
    );
    answer = ans.text.trim();
  } catch (e) {
    answer = `（生成回答失败：${(e as Error).message}）以下是检索到的相关条目。`;
  }
  return { answer, subQueries, hits, costNote: `${subQueries.length} 个子查询 · ${hits.length} 条命中` };
}
