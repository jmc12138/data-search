/**
 * OpenAI 兼容的问答端点（/v1/chat/completions + /v1/models），给 Open WebUI 等聊天前端接入。
 * 链路：多轮历史 → LLM 把追问改写成独立问题 → agentic 检索（拆子查询 → FTS+向量混合 → 融合去重）
 * → 依据命中条目流式作答（带 [编号] 引用，末尾附来源清单）。作答走现有 Anthropic 兼容封装。
 */
import type { ServerResponse } from 'node:http';
import type Database from 'better-sqlite3';
import { completeDeepseek, completeDeepseekStream, MODEL_FLASH, parseJsonLoose } from '../llm.js';
import { stripFences } from '../classification/prompt.js';
import type { ChatMsg } from '../llm/transport.js';
import { retrieveForSearch } from './agent.js';
import { aggregatorDrilldown } from './graph.js';
import type { SearchHit } from './store.js';
import { settings } from '../config.js';

type DB = InstanceType<typeof Database>;

export const CHAT_MODEL_ID = 'datasearch-rag';
const RETRIEVE_LIMIT = 1000; // 防爆上限；实际条数由相关度阈值截断（见 retrieveForSearch），不再固定 40
const CONTEXT_HITS = 40; // 注入作答 LLM 的条目上限（控 token）；命中总数不受此限，仍全量计入 footer/下载
const HISTORY_TURNS = 12; // 传给作答 LLM 的最近历史条数（user+assistant 合计）
const ANSWER_MAX_TOKENS = 2048;

const CONDENSE_SYSTEM = `你是检索问题改写器。给你一段对话历史和用户最新的问题，把最新问题改写成一个不依赖上下文、可独立检索的完整问题（保留领域词、型号、协议名等关键要素；中英文关键词都可以）。只输出 JSON：{"question":"..."}，不要解释。`;

const CHAT_ANSWER_SYSTEM = `你是 SDR/无线电/水声频谱资产知识库的问答助手。依据"检索到的条目"回答用户问题：
- 只依据给出的条目作答，不要编造；条目不足以回答就直说"库中信息有限"，并建议换个问法。
- 用简洁中文，先给结论再列要点；条目均为库中提炼的结构化数据（软件/协议/硬件/资产/聚合站）。
- 引用具体条目时用 [编号] 标注（对应条目前的序号）。
- 涉及资产/在线状态时提醒"为模型抽取值、非主动探活"。
- 若上下文含"结构化事实（来自关系图）"，优先采用其中的数量/频段/权限等确切数据，不要笼统说"库中信息有限"。
- 支持多轮追问：结合对话历史理解指代（如"它""这个协议"）。`;

interface OaiMessage {
  role: string;
  content: unknown;
}

/** OpenAI 消息 content 可能是字符串或分段数组，统一取文本。 */
function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('');
  }
  return '';
}

/** 取对话历史（user/assistant 轮）与最新用户问题。 */
function parseConversation(messages: OaiMessage[]): { history: ChatMsg[]; question: string } {
  const turns: ChatMsg[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue; // system 由我们自己控制
    const text = contentText(m.content).trim();
    if (!text) continue;
    turns.push({ role: m.role, content: text });
  }
  let question = '';
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'user') {
      question = turns[i].content;
      turns.splice(i);
      break;
    }
  }
  return { history: turns.slice(-HISTORY_TURNS), question };
}

/** 有历史时把追问改写成可独立检索的问题；失败/无历史则用原问题。 */
async function condenseQuestion(history: ChatMsg[], question: string): Promise<string> {
  if (!history.length) return question;
  const convo = history.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`).join('\n');
  try {
    const r = await completeDeepseek(
      MODEL_FLASH,
      CONDENSE_SYSTEM,
      [{ role: 'user', content: `对话历史：\n${convo}\n\n最新问题：${question}` }],
      512,
    );
    const obj = parseJsonLoose(stripFences(r.text)) as { question?: unknown };
    if (typeof obj.question === 'string' && obj.question.trim()) return obj.question.trim();
  } catch {
    /* 改写失败则用原问题检索 */
  }
  return question;
}

function buildContext(hits: SearchHit[]): string {
  return hits
    .map((h, i) => `[${i + 1}] (${h.kind}) ${h.title}\n${(h.body ?? '').slice(0, 500)}${h.url ? '\nURL: ' + h.url : ''}`)
    .join('\n\n');
}

/** 答案末尾的来源清单（标题 + 链接）+ 命中 JSON 下载链接，方便在聊天窗直接点开。 */
function sourcesFooter(hits: SearchHit[], query: string): string {
  if (!hits.length) return '';
  const lines = hits.slice(0, 10).map((h, i) => `[${i + 1}] ${h.kind} · ${h.title}${h.url ? ' — ' + h.url : ''}`);
  const base = settings.PUBLIC_BASE_URL || 'http://localhost:8888';
  const dl = `${base}/api/search/export?kind=all&limit=1000&q=${encodeURIComponent(query)}`;
  return `\n\n---\n检索来源（前 ${lines.length} 条 / 共 ${hits.length} 条命中）：\n${lines.join('\n')}\n[⬇ 下载命中条目全字段 JSON](${dl})`;
}

interface OaiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

function toOaiUsage(u: { prompt_tokens?: number; completion_tokens?: number } | null): OaiUsage {
  const pin = u?.prompt_tokens ?? 0;
  const pout = u?.completion_tokens ?? 0;
  return { prompt_tokens: pin, completion_tokens: pout, total_tokens: pin + pout };
}

function sseChunk(id: string, model: string, delta: Record<string, unknown>, finish: string | null, usage?: OaiUsage): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

/** GET /v1/models：让聊天前端能发现本模型。 */
export function handleModels(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({
    object: 'list',
    data: [{ id: CHAT_MODEL_ID, object: 'model', created: 0, owned_by: 'data-search' }],
  }));
}

/** POST /v1/chat/completions：OpenAI 兼容问答（默认流式）。 */
export async function handleChatCompletions(db: DB, res: ServerResponse, body: string): Promise<void> {
  let parsed: { messages?: OaiMessage[]; stream?: boolean; model?: string };
  try {
    parsed = JSON.parse(body || '{}') as typeof parsed;
  } catch {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: '请求体不是合法 JSON' } }));
    return;
  }
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const { history, question } = parseConversation(messages);
  const stream = parsed.stream !== false;
  const model = parsed.model || CHAT_MODEL_ID;
  const id = 'chatcmpl-' + Math.random().toString(36).slice(2, 12);

  if (!question) {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'messages 里没有用户问题' } }));
    return;
  }

  const answerMessages = (context: string): ChatMsg[] => [
    ...history,
    { role: 'user' as const, content: `用户问题：${question}\n\n检索到的条目：\n${context}\n\n请作答。` },
  ];

  try {
    const standalone = await condenseQuestion(history, question);
    // 点名某聚合站时，沿关系图下钻其聚合的软件/设备/频段/权限，作为结构化事实置顶注入；
    // 图事实已覆盖主体答案时检索只作补充，跳过 LLM 拆解（省一次调用、降延迟、减少无关条目混入）。
    const drill = aggregatorDrilldown(db, standalone) ?? aggregatorDrilldown(db, question);
    const { hits, subQueries } = await retrieveForSearch(db, standalone, 'all', RETRIEVE_LIMIT, { decompose: !drill });
    const retrieved = hits.length ? buildContext(hits.slice(0, CONTEXT_HITS)) : '（本次检索没有命中任何条目）';
    const context = drill ? `${drill}\n\n${retrieved}` : retrieved;
    const footer = sourcesFooter(hits, standalone) + (subQueries.length > 1 ? `\n检索子查询：${subQueries.join(' / ')}` : '');

    if (stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(sseChunk(id, model, { role: 'assistant', content: '' }, null));
      let wrote = false;
      const onDelta = (t: string): void => {
        wrote = true;
        res.write(sseChunk(id, model, { content: t }, null));
      };
      let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
      try {
        const r = await completeDeepseekStream(MODEL_FLASH, CHAT_ANSWER_SYSTEM, answerMessages(context), ANSWER_MAX_TOKENS, onDelta);
        usage = r.usage;
      } catch {
        // 流式失败：尚未输出时回退非流式重答；已输出部分内容则只补中断注释，避免重复正文。
        if (wrote) {
          res.write(sseChunk(id, model, { content: '\n（流式中断，以上为部分回答）' }, null));
        } else {
          try {
            const r = await completeDeepseek(MODEL_FLASH, CHAT_ANSWER_SYSTEM, answerMessages(context), ANSWER_MAX_TOKENS);
            usage = r.usage;
            onDelta(r.text.trim());
          } catch (e2) {
            onDelta(`（生成回答失败：${(e2 as Error).message}）以下为检索到的相关条目。`);
          }
        }
      }
      if (footer) res.write(sseChunk(id, model, { content: footer }, null));
      res.write(sseChunk(id, model, {}, 'stop', toOaiUsage(usage)));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    let answer = '';
    let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
    try {
      const r = await completeDeepseek(MODEL_FLASH, CHAT_ANSWER_SYSTEM, answerMessages(context), ANSWER_MAX_TOKENS);
      answer = r.text.trim();
      usage = r.usage;
    } catch (e) {
      answer = `（生成回答失败：${(e as Error).message}）以下为检索到的相关条目。`;
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: answer + footer }, finish_reason: 'stop' }],
      usage: toOaiUsage(usage),
    }));
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: (e as Error).message } }));
    } else {
      res.end();
    }
  }
}
