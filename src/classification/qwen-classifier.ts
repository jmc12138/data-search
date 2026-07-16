import { fetch as undiciFetch } from 'undici';
import pRetry, { AbortError } from 'p-retry';
import { z } from 'zod';
import { settings } from '../config.js';
import { labelDispatcher, LLM_RETRY_OPTS, sanitizeUnicode } from '../llm/transport.js';
import { composeText } from '../dataset/chunking.js';
import {
  ASSET_TYPES,
  DISCOVERY_TYPES,
  PAGE_ROLES,
  normalizePageLabel,
  type PageLabel,
} from '../taxonomy.js';

/**
 * 本地 Qwen4B 分类服务客户端。
 *
 * 训练产物是「Qwen4B encoder + 5 个分类头」（training/model.py 的
 * HierarchicalPageClassifier），推理走 training/predict.py 的 `predict_text`：
 * 逐块编码 → mean-pool → 每个维度 `logits[dim].argmax` 解码。这不是生成式补全，
 * vLLM/chat 接口调不到分类头。因此由 training/serve.py 起一个 HTTP 服务承载该模型，
 * 这里只做 HTTP 客户端：POST {domain,title,text} → 拿五维标签。
 *
 * 发送的 text 用 composeText(title, body) 组装，与 build-dataset.ts 训练时的
 * `text` 字段（title + '\n' + body）保持一致。
 */

export interface QwenClassifyInput {
  domain: string | null;
  title: string | null;
  /** 页面正文（pages.text，未含标题）。 */
  text: string | null;
}

/** 分类服务响应：只要求给五个分类维度，其余（实体名/证据）由规则补默认。 */
const ServiceResponseSchema = z.object({
  is_asset: z.boolean(),
  asset_type: z.string().nullable().optional(),
  is_discovery: z.boolean(),
  discovery_type: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
});

type ServiceResponse = z.infer<typeof ServiceResponseSchema>;

function inEnum<T extends readonly string[]>(
  allowed: T,
  value: string | null | undefined,
): T[number] | null {
  return value != null && (allowed as readonly string[]).includes(value)
    ? (value as T[number])
    : null;
}

/** 服务响应 → PageLabel（分类器不产实体名/证据，走后续抽取阶段）。 */
export function toPageLabel(response: ServiceResponse): PageLabel {
  return normalizePageLabel({
    is_asset: response.is_asset,
    asset_type: inEnum(ASSET_TYPES, response.asset_type),
    is_discovery: response.is_discovery,
    discovery_type: inEnum(DISCOVERY_TYPES, response.discovery_type),
    role: inEnum(PAGE_ROLES, response.role),
    entity_name: null,
    confidence: response.confidence ?? 1,
    evidence: 'qwen4b 分类器',
  });
}

/** 调本地 Qwen4B 分类服务给单页打标；服务不可达/响应非法时抛错（由调用方 catch）。 */
export async function classifyPageViaQwen(input: QwenClassifyInput): Promise<PageLabel> {
  const url = settings.QWEN_CLASSIFIER_URL;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (settings.QWEN_API_KEY) headers.Authorization = `Bearer ${settings.QWEN_API_KEY}`;
  const payload = JSON.stringify({
    domain: input.domain ?? '',
    title: input.title ?? '',
    text: sanitizeUnicode(composeText(input.title, input.text ?? '')),
  });
  const raw = await pRetry(
    async () => {
      const response = await undiciFetch(url, {
        method: 'POST',
        headers,
        body: payload,
        dispatcher: labelDispatcher,
        signal: AbortSignal.timeout(settings.QWEN_REQUEST_TIMEOUT_MS),
      });
      if (response.status === 429 || response.status >= 500) {
        const text = await response.text().catch(() => '');
        throw new Error(`Qwen4B 分类服务 HTTP ${response.status}: ${text.slice(0, 200)}`);
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new AbortError(`Qwen4B 分类服务 HTTP ${response.status}: ${text.slice(0, 300)}`);
      }
      return (await response.json()) as unknown;
    },
    LLM_RETRY_OPTS,
  );
  return toPageLabel(ServiceResponseSchema.parse(raw));
}
