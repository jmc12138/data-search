import {
  Agent,
  EnvHttpProxyAgent,
  fetch as undiciFetch,
  setGlobalDispatcher,
} from 'undici';
import pRetry, { AbortError } from 'p-retry';
import { resolve4 } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { settings } from '../config.js';
import { addUsage } from './usage.js';

export interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
}

let proxyReady = false;

export function initProxy(): void {
  if (proxyReady) return;
  // 没配代理时不装 EnvHttpProxyAgent：直连本就是 undici 默认行为，
  // 且避免 Node 22 的 [UNDICI-EHPA] experimental 警告。
  if (settings.HTTPS_PROXY || settings.HTTP_PROXY) {
    try {
      setGlobalDispatcher(new EnvHttpProxyAgent());
    } catch {
      // ignore：保持默认直连
    }
  }
  proxyReady = true;
}

/**
 * 用 c-ares（resolve4，UDP 直查 DNS）代替 getaddrinfo 做域名解析：
 * proxychains 的 proxy_dns 会劫持 getaddrinfo 返回假 IP 强制进代理；
 * 解出真实 IP 后，命中 proxychains localnet（PROXYCHAINS_DIRECT_HOSTS）的直连。
 * 首次解析结果永久缓存，与启动时写进 localnet 的 IP 保持一致。
 */
const dnsCache = new Map<string, string>();
const caresLookup: LookupFunction = (hostname, options, callback) => {
  const done = (ip: string) => {
    if (options.all) callback(null, [{ address: ip, family: 4 }]);
    else callback(null, ip, 4);
  };
  const cached = dnsCache.get(hostname);
  if (cached) return done(cached);
  resolve4(hostname, (err, addrs) => {
    if (err || !addrs?.length) return callback(err ?? new Error(`resolve4 无结果: ${hostname}`), '', 4);
    dnsCache.set(hostname, addrs[0]);
    done(addrs[0]);
  });
};

export const labelDispatcher = new Agent({
  connections: settings.LLM_HTTP_CONNECTIONS,
  connect: { lookup: caresLookup },
  connectTimeout: 30_000,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 300_000,
  bodyTimeout: 300_000,
  headersTimeout: 300_000,
});

export function anthropicMessagesUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/messages`;
}

export function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  };
}

export function sanitizeUnicode(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input.slice(i, i + 2);
        i++;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += input[i];
    }
  }
  return out;
}

/** LLM 调用重试策略：与 fetcher/http.ts 同走 p-retry，指数退避 2s 起步、封顶 30s、带随机抖动。 */
export const LLM_RETRY_OPTS = {
  retries: 6,
  minTimeout: 2_000,
  maxTimeout: 30_000,
  factor: 2,
  randomize: true,
} as const;

/** Anthropic 服务端联网搜索工具（DeepSeek 兼容），由服务端执行、结果直接进上下文。 */
export const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search' } as const;

export async function anthropicMessages(
  providerName: string,
  baseUrl: string,
  apiKey: string,
  system: string,
  messages: ChatMsg[],
  model: string,
  maxTokens: number,
  tools?: ReadonlyArray<Record<string, unknown>>,
): Promise<{ text: string; usage: ChatUsage }> {
  initProxy();
  const url = anthropicMessagesUrl(baseUrl);
  const headers = anthropicHeaders(apiKey);
  const payload = JSON.stringify({
    model,
    max_tokens: maxTokens,
    system: sanitizeUnicode(system),
    messages: messages.map((message) => ({
      role: message.role,
      content: sanitizeUnicode(message.content),
    })),
    ...(tools && tools.length ? { tools } : {}),
  });
  return pRetry(
    async () => {
      const response = await undiciFetch(url, {
        method: 'POST',
        headers,
        body: payload,
        dispatcher: labelDispatcher,
        signal: AbortSignal.timeout(300_000),
      });
      if (response.status === 429 || response.status >= 500) {
        const text = await response.text().catch(() => '');
        const message = `${providerName} HTTP ${response.status}: ${text.slice(0, 200)}`;
        if (
          response.status === 429
          && (text.includes('"1310"') || text.includes('7 天使用上限'))
        ) {
          throw new AbortError(message);
        }
        throw new Error(message);
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new AbortError(
          `${providerName} HTTP ${response.status}: ${text.slice(0, 300)}`,
        );
      }
      const result = (await response.json()) as {
        content?: Array<{ type: string; text?: string }>;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
      const text = (result.content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('')
        .trim();
      const usage = result.usage ?? {};
      return {
        text,
        usage: {
          prompt_tokens: usage.input_tokens,
          completion_tokens: usage.output_tokens,
          prompt_cache_hit_tokens: usage.cache_read_input_tokens,
        },
      };
    },
    LLM_RETRY_OPTS,
  );
}

/**
 * Anthropic /v1/messages 流式补全（DeepSeek 兼容）：SSE 逐块回调 onDelta，返回完整文本+用量。
 * 不做 p-retry（流式一旦开始就无法幂等重试）；失败由调用方回退非流式。
 */
export async function anthropicMessagesStream(
  providerName: string,
  baseUrl: string,
  apiKey: string,
  system: string,
  messages: ChatMsg[],
  model: string,
  maxTokens: number,
  onDelta: (text: string) => void,
  usageOut?: ChatUsage,
): Promise<{ text: string; usage: ChatUsage }> {
  initProxy();
  const url = anthropicMessagesUrl(baseUrl);
  const headers = anthropicHeaders(apiKey);
  const payload = JSON.stringify({
    model,
    max_tokens: maxTokens,
    stream: true,
    system: sanitizeUnicode(system),
    messages: messages.map((message) => ({
      role: message.role,
      content: sanitizeUnicode(message.content),
    })),
  });
  const response = await undiciFetch(url, {
    method: 'POST',
    headers,
    body: payload,
    dispatcher: labelDispatcher,
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    throw new Error(`${providerName} HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  const usage: ChatUsage = usageOut ?? {}; // 调用方传入时可在流中断后拿到已收到的部分 usage
  const handleEvent = (data: string): void => {
    if (!data || data === '[DONE]') return;
    let ev: {
      type?: string;
      delta?: { type?: string; text?: string };
      message?: { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number } };
      usage?: { output_tokens?: number };
    };
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
      text += ev.delta.text;
      onDelta(ev.delta.text);
    } else if (ev.type === 'message_start' && ev.message?.usage) {
      usage.prompt_tokens = ev.message.usage.input_tokens;
      usage.prompt_cache_hit_tokens = ev.message.usage.cache_read_input_tokens;
    } else if (ev.type === 'message_delta' && ev.usage) {
      usage.completion_tokens = ev.usage.output_tokens;
    }
  };
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith('data:')) handleEvent(line.slice(5).trim());
    }
  }
  return { text: text.trim(), usage };
}

/** DeepSeek 模型 → 计费分桶（flash / pro）；未知模型按 pro（贵桶）计并告警，避免默默估低。 */
function deepseekBucket(model: string): 'flash' | 'pro' {
  if (model === settings.DEEPSEEK_MODEL_FLASH) return 'flash';
  if (model !== settings.DEEPSEEK_MODEL_PRO) {
    console.error(`[llm] 未知 DeepSeek 模型 ${model}，按 pro 单价记账`);
  }
  return 'pro';
}

// 下面三个封装是 DeepSeek 调用的唯一入口，内部统一记账（addUsage → spendSink 落库）；
// 调用方不要再手动 addUsage，否则会重复计费。

export async function completeDeepseekStream(
  model: string,
  system: string,
  messages: ChatMsg[],
  maxTokens: number,
  onDelta: (text: string) => void,
): Promise<{ text: string; usage: ChatUsage }> {
  const bucket = deepseekBucket(model);
  const partial: ChatUsage = {};
  try {
    const r = await anthropicMessagesStream(
      'DeepSeek',
      settings.DEEPSEEK_BASE_URL,
      settings.DEEPSEEK_API_KEY,
      system,
      messages,
      model,
      maxTokens,
      onDelta,
      partial,
    );
    addUsage(bucket, r.usage);
    return r;
  } catch (e) {
    // 流中断：token 可能已计费，按已收到的 usage 兑底记账，不丢账。
    if (partial.prompt_tokens !== undefined || partial.completion_tokens !== undefined) {
      addUsage(bucket, partial);
    }
    throw e;
  }
}

export async function completeDeepseek(
  model: string,
  system: string,
  messages: ChatMsg[],
  maxTokens: number,
): Promise<{ text: string; usage: ChatUsage }> {
  const r = await anthropicMessages(
    'DeepSeek',
    settings.DEEPSEEK_BASE_URL,
    settings.DEEPSEEK_API_KEY,
    system,
    messages,
    model,
    maxTokens,
  );
  addUsage(deepseekBucket(model), r.usage);
  return r;
}

/** 同 completeDeepseek，但开启服务端联网搜索（模型自行检索并进上下文，最终返回文本块）。 */
export async function completeDeepseekWebSearch(
  model: string,
  system: string,
  messages: ChatMsg[],
  maxTokens: number,
): Promise<{ text: string; usage: ChatUsage }> {
  const r = await anthropicMessages(
    'DeepSeek',
    settings.DEEPSEEK_BASE_URL,
    settings.DEEPSEEK_API_KEY,
    system,
    messages,
    model,
    maxTokens,
    [WEB_SEARCH_TOOL],
  );
  addUsage(deepseekBucket(model), r.usage);
  return r;
}
