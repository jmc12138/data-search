import OpenAI from 'openai';
import { setGlobalDispatcher, EnvHttpProxyAgent, Agent, fetch as undiciFetch } from 'undici';
import pLimit from 'p-limit';
import { jsonrepair } from 'jsonrepair';
import { settings } from './config.js';

/**
 * 全局代理初始化：EnvHttpProxyAgent 自动读取 HTTP_PROXY / HTTPS_PROXY / NO_PROXY
 * （dotenv 已把 .env 注入 process.env）。fetch 与 openai SDK 都遵循代理配置，
 * 且 NO_PROXY（默认含 api.deepseek.com）会绕过代理直连。
 */
let proxyReady = false;
export function initProxy(): void {
  if (proxyReady) return;
  try {
    setGlobalDispatcher(new EnvHttpProxyAgent());
  } catch {
    // 无代理或 undici 版本不支持时静默降级（直连）
  }
  proxyReady = true;
}

export const MODEL_FLASH = settings.DEEPSEEK_MODEL_FLASH;
export const MODEL_PRO = settings.DEEPSEEK_MODEL_PRO;
export const PRO_MAX_TOKENS = settings.DEEPSEEK_PRO_MAX_TOKENS;
export const MODEL_ZHIPU = settings.ZHIPU_MODEL;

/* ---------------- 双模型客户端（高重试，扛 100 并发下的 429）---------------- */

let _flash: OpenAI | null = null;
let _pro: OpenAI | null = null;

/** 批量网页分析用（便宜、1M 上下文）。 */
export function flash(): OpenAI {
  initProxy();
  if (!_flash) {
    _flash = new OpenAI({
      apiKey: settings.DEEPSEEK_API_KEY,
      baseURL: settings.DEEPSEEK_BASE_URL,
      maxRetries: 10, // 429/5xx 自动指数退避（SDK 遵循 retry-after）
      timeout: 120_000,
    });
  }
  return _flash;
}

/** agentic 搜索 / 意图解析用（更强、更贵）。 */
export function pro(): OpenAI {
  initProxy();
  if (!_pro) {
    _pro = new OpenAI({
      apiKey: settings.DEEPSEEK_API_KEY,
      baseURL: settings.DEEPSEEK_BASE_URL,
      maxRetries: 10,
      timeout: 300_000, // pro 推理慢，给足超时
    });
  }
  return _pro;
}

/* ---------------- 打标签模型统一接口（屏蔽 DeepSeek / 智谱 线路差异）---------------- */
/* 智谱走 Anthropic 兼容端点（coding plan 覆盖 glm-5.2，绕开按量计费余额检查）：
 *   POST {ZHIPU_ANTHROPIC_URL}/v1/messages   Authorization: Bearer <key>   Messages 格式
 * DeepSeek 走 OpenAI 兼容端点 /chat/completions。两者由 LabelModel.complete() 统一。 */

/** 打标签 provider：'deepseek-pro'（DeepSeek v4-pro）| 'glm-5.2'（智谱，Anthropic 端点）。 */
export type LabelProvider = 'deepseek-pro' | 'glm-5.2';
export interface ChatMsg { role: 'user' | 'assistant'; content: string }
export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
}

export interface LabelModel {
  provider: LabelProvider;
  model: string;
  /** 调用：system + 多轮消息 → {text, usage}。屏蔽 OpenAI/Anthropic 线路差异。 */
  complete: (system: string, messages: ChatMsg[], maxTokens?: number) => Promise<{ text: string; usage: ChatUsage }>;
  /** max_tokens：DeepSeek pro=384000（推理预算），GLM=8192（Anthropic 端点必填）。 */
  maxTokens?: number;
}

/**
 * 智谱专用 undici Agent：限制物理连接数 + keep-alive 复用。逻辑高并发时请求在少数
 * 持久连接上排队，而非每次新建 TCP（直接用全局 fetch 在并发>5 时会 UND_ERR_CONNECT_TIMEOUT）。
 * 智谱国内直连，此 Agent 不走代理。
 */
const zhipuDispatcher = new Agent({
  connections: 6,
  connectTimeout: 30_000,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 300_000,
  bodyTimeout: 300_000,
  headersTimeout: 300_000,
});

/** 智谱 Anthropic 端点调用（429/5xx 指数退避重试，扛批量）。 */
async function zhipuAnthropicMessages(
  system: string,
  messages: ChatMsg[],
  model: string,
  maxTokens: number,
): Promise<{ text: string; usage: ChatUsage }> {
  initProxy();
  const url = `${settings.ZHIPU_ANTHROPIC_URL}/v1/messages`;
  const headers = {
    Authorization: `Bearer ${settings.ZHIPU_API_KEY}`,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  };
  const payload = JSON.stringify({
    model,
    max_tokens: maxTokens,
    system,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  });
  let lastErr: Error | undefined;
  for (let attempt = 0; attempt <= 6; attempt++) {
    if (attempt > 0) {
      const wait = Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500);
      await new Promise((r) => setTimeout(r, wait));
    }
    try {
      const resp = await undiciFetch(url, { method: 'POST', headers, body: payload, dispatcher: zhipuDispatcher, signal: AbortSignal.timeout(300_000) });
      if (resp.status === 429 || resp.status >= 500) {
        const t = await resp.text().catch(() => '');
        lastErr = new Error(`智谱 HTTP ${resp.status}: ${t.slice(0, 200)}`);
        continue; // 退避重试
      }
      if (!resp.ok) {
        const t = await resp.text().catch(() => '');
        throw new Error(`智谱 HTTP ${resp.status}: ${t.slice(0, 300)}`);
      }
      const j = (await resp.json()) as {
        content?: Array<{ type: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
      };
      const text = (j.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();
      const u = j.usage ?? {};
      return {
        text,
        usage: { prompt_tokens: u.input_tokens, completion_tokens: u.output_tokens, prompt_cache_hit_tokens: u.cache_read_input_tokens },
      };
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      // 网络/超时错误也重试
    }
  }
  throw lastErr ?? new Error('智谱调用失败');
}

const LABEL_PROVIDERS: Record<LabelProvider, () => LabelModel> = {
  'deepseek-pro': () => ({
    provider: 'deepseek-pro',
    model: MODEL_PRO,
    maxTokens: PRO_MAX_TOKENS,
    complete: async (system, messages, maxTokens) => {
      const resp = await pro().chat.completions.create({
        model: MODEL_PRO,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        messages: [{ role: 'system', content: system }, ...messages],
      });
      const u = resp.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number } | undefined;
      return {
        text: resp.choices[0]?.message?.content ?? '',
        usage: { prompt_tokens: u?.prompt_tokens, completion_tokens: u?.completion_tokens, prompt_cache_hit_tokens: u?.prompt_cache_hit_tokens },
      };
    },
  }),
  'glm-5.2': () => ({
    provider: 'glm-5.2',
    model: MODEL_ZHIPU,
    maxTokens: 8192,
    complete: async (system, messages, maxTokens) =>
      zhipuAnthropicMessages(system, messages, MODEL_ZHIPU, maxTokens ?? 8192),
  }),
};

/** 打标签用的统一模型。override（CLI --model）优先于 config.LABEL_PROVIDER。 */
export function labelModel(override?: string): LabelModel {
  const key = (override && override in LABEL_PROVIDERS ? override : settings.LABEL_PROVIDER) as LabelProvider;
  return LABEL_PROVIDERS[key]();
}

/* ---------------- 并发控制（#7，默认 LLM_CONCURRENCY=100）---------------- */

const concurrency = settings.LLM_CONCURRENCY > 0 ? settings.LLM_CONCURRENCY : 100;
const limiter = pLimit(concurrency);

/**
 * 把一批异步任务按并发上限调度执行。
 * - 传 concurrency（>0）：用临时限流器，按该值限并发（如 classify 的 --concurrency）。
 * - 不传 / <=0：走全局 limiter（默认 LLM_CONCURRENCY=100）。
 */
export function runConcurrent<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency?: number,
): Promise<T[]> {
  const lim = concurrency && concurrency > 0 ? pLimit(concurrency) : limiter;
  return Promise.all(tasks.map((t) => lim(t)));
}

/* ---------------- JSON 安全解析（#11）---------------- */

/** 先 JSON.parse，失败则用 jsonrepair 修复后再 parse。返回普通对象。 */
export function parseJsonLoose(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(jsonrepair(raw));
  }
}

/* ---------------- token 计数（#18 成本监控）---------------- */

export interface TokenStats {
  flashIn: number;
  flashOut: number;
  proIn: number;
  proOut: number;
  cacheHits: number;
  calls: number;
}

const stats: TokenStats = { flashIn: 0, flashOut: 0, proIn: 0, proOut: 0, cacheHits: 0, calls: 0 };

export function addUsage(
  model: 'flash' | 'pro',
  usage: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number } | undefined,
): void {
  stats.calls += 1;
  if (!usage) return;
  const inT = usage.prompt_tokens ?? 0;
  const outT = usage.completion_tokens ?? 0;
  if (model === 'flash') {
    stats.flashIn += inT;
    stats.flashOut += outT;
  } else {
    stats.proIn += inT;
    stats.proOut += outT;
  }
  // DeepSeek 返回 prompt_cache_hit_tokens 表示前缀缓存命中
  if (usage.prompt_cache_hit_tokens && usage.prompt_cache_hit_tokens > 0) stats.cacheHits += usage.prompt_cache_hit_tokens;
}

export function tokenSnapshot(): TokenStats {
  return { ...stats };
}

/** 粗估成本（美元），按计划价 flash $0.14/$0.28、pro $0.43/$0.87 每 1M token。 */
export function estimatedCostUsd(): { flash: number; pro: number; total: number } {
  const flash = (stats.flashIn / 1e6) * 0.14 + (stats.flashOut / 1e6) * 0.28;
  const pro = (stats.proIn / 1e6) * 0.43 + (stats.proOut / 1e6) * 0.87;
  return { flash, pro, total: flash + pro };
}
