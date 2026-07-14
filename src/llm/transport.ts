import {
  Agent,
  EnvHttpProxyAgent,
  fetch as undiciFetch,
  setGlobalDispatcher,
} from 'undici';
import { settings } from '../config.js';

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
  try {
    setGlobalDispatcher(new EnvHttpProxyAgent());
  } catch {
    // No proxy configuration means direct connections are already correct.
  }
  proxyReady = true;
}

const labelDispatcher = new Agent({
  connections: 6,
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

class NonRetryableProviderError extends Error {}

export async function anthropicMessages(
  providerName: string,
  baseUrl: string,
  apiKey: string,
  system: string,
  messages: ChatMsg[],
  model: string,
  maxTokens: number,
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
  });
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= 6; attempt++) {
    if (attempt > 0) {
      const wait = Math.min(30_000, 1000 * 2 ** attempt)
        + Math.floor(Math.random() * 500);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    try {
      const response = await undiciFetch(url, {
        method: 'POST',
        headers,
        body: payload,
        dispatcher: labelDispatcher,
        signal: AbortSignal.timeout(300_000),
      });
      if (response.status === 429 || response.status >= 500) {
        const text = await response.text().catch(() => '');
        const error = new Error(
          `${providerName} HTTP ${response.status}: ${text.slice(0, 200)}`,
        );
        if (
          response.status === 429
          && (text.includes('"1310"') || text.includes('7 天使用上限'))
        ) {
          throw new NonRetryableProviderError(error.message);
        }
        lastError = error;
        continue;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new NonRetryableProviderError(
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
    } catch (error) {
      if (error instanceof NonRetryableProviderError) throw error;
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError ?? new Error(`${providerName} 调用失败`);
}

export function completeDeepseek(
  model: string,
  system: string,
  messages: ChatMsg[],
  maxTokens: number,
): Promise<{ text: string; usage: ChatUsage }> {
  return anthropicMessages(
    'DeepSeek',
    settings.DEEPSEEK_BASE_URL,
    settings.DEEPSEEK_API_KEY,
    system,
    messages,
    model,
    maxTokens,
  );
}
