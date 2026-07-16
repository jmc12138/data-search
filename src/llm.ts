import { settings } from './config.js';
import {
  LABEL_PROVIDER_NAMES,
  CONSENSUS_PROVIDER_NAMES,
  type LabelProvider,
} from './llm/provider.js';
import {
  anthropicMessages,
  completeDeepseek,
  completeOpenAIChat,
  type ChatMsg,
  type ChatUsage,
} from './llm/transport.js';
import type { UsageBucket } from './llm/usage.js';

export const MODEL_FLASH = settings.DEEPSEEK_MODEL_FLASH;
export const MODEL_PRO = settings.DEEPSEEK_MODEL_PRO;
export const PRO_MAX_TOKENS = settings.DEEPSEEK_PRO_MAX_TOKENS;
export const MODEL_ZHIPU = settings.ZHIPU_MODEL;
export const MODEL_QWEN = settings.QWEN_MODEL_PATH;

export { LABEL_PROVIDER_NAMES, CONSENSUS_PROVIDER_NAMES };
export type { LabelProvider };

export interface LabelModel {
  provider: LabelProvider;
  model: string;
  complete: (
    system: string,
    messages: ChatMsg[],
    maxTokens?: number,
  ) => Promise<{ text: string; usage: ChatUsage }>;
  maxTokens?: number;
}

const LABEL_PROVIDERS: Record<LabelProvider, () => LabelModel> = {
  'deepseek-pro': () => ({
    provider: 'deepseek-pro',
    model: MODEL_PRO,
    maxTokens: PRO_MAX_TOKENS,
    complete: async (system, messages, maxTokens) =>
      completeDeepseek(
        MODEL_PRO,
        system,
        messages,
        maxTokens ?? PRO_MAX_TOKENS,
      ),
  }),
  'glm-5.2': () => ({
    provider: 'glm-5.2',
    model: MODEL_ZHIPU,
    maxTokens: 8192,
    complete: async (system, messages, maxTokens) =>
      anthropicMessages(
        '智谱',
        settings.ZHIPU_BASE_URL,
        settings.ZHIPU_API_KEY,
        system,
        messages,
        MODEL_ZHIPU,
        maxTokens ?? 8192,
      ),
  }),
  'qwen4b': () => ({
    provider: 'qwen4b',
    model: MODEL_QWEN,
    maxTokens: settings.QWEN_MAX_TOKENS,
    complete: async (system, messages, maxTokens) =>
      completeOpenAIChat(
        'Qwen4B',
        settings.QWEN_BASE_URL,
        settings.QWEN_API_KEY,
        MODEL_QWEN,
        system,
        messages,
        maxTokens ?? settings.QWEN_MAX_TOKENS,
      ),
  }),
};

export function isLabelProvider(value: string): value is LabelProvider {
  return value in LABEL_PROVIDERS;
}

export function labelModel(provider: LabelProvider): LabelModel {
  return LABEL_PROVIDERS[provider]();
}

/** provider → usage 统计分桶：本地 qwen4b 与订阅 glm 一样不按量计费。 */
export function usageBucketFor(provider: LabelProvider): UsageBucket {
  if (provider === 'glm-5.2') return 'glm';
  if (provider === 'qwen4b') return 'qwen';
  return 'pro';
}

export {
  anthropicHeaders,
  anthropicMessagesUrl,
  completeDeepseek,
  initProxy,
  sanitizeUnicode,
  type ChatMsg,
  type ChatUsage,
} from './llm/transport.js';

export { runConcurrent } from './llm/concurrency.js';
export { parseJsonLoose } from './llm/json.js';
export {
  UsageTracker,
  addUsage,
  estimatedCostUsd,
  resetUsage,
  tokenSnapshot,
  type TokenStats,
} from './llm/usage.js';
