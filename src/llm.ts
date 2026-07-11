import OpenAI from 'openai';
import { setGlobalDispatcher, EnvHttpProxyAgent } from 'undici';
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
