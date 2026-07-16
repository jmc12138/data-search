import { fetch as undiciFetch } from 'undici';
import { isIP } from 'node:net';
import { resolve4 } from 'node:dns/promises';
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
 * vLLM/chat 接口调不到分类头。服务端有两种承载方式，按 QWEN_CLASSIFIER_URL 自动识别：
 * - Triton（推荐，URL 含 `/v2/models/`）：training/triton/ 的 Python backend，
 *   动态 batching 把并发请求攒 batch 一次 GPU 前向；
 * - 简易 serve.py（URL 指向 `/classify`）：POST {domain,title,text} → 五维标签。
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

/** Triton HTTP 推理响应（KServe v2 协议）：LABEL 输出是标签 JSON 字符串。 */
const TritonResponseSchema = z.object({
  outputs: z.array(z.object({
    name: z.string(),
    data: z.array(z.string()).min(1),
  })).min(1),
});

/** URL 指向 Triton 的 KServe v2 推理端点（/v2/models/<name>/infer）则走 Triton 协议。 */
export function isTritonEndpoint(url: string): boolean {
  return url.includes('/v2/models/');
}

/** 组请求体：Triton 走 KServe v2（TEXT 张量），serve.py 走 {domain,title,text}。 */
export function buildRequestBody(url: string, domain: string, title: string, text: string): string {
  if (isTritonEndpoint(url)) {
    return JSON.stringify({
      // shape = [batch, dims]：config.pbtxt 有 max_batch_size 时 KServe v2 请求需带 batch 维。
      inputs: [{ name: 'TEXT', shape: [1, 1], datatype: 'BYTES', data: [text] }],
    });
  }
  return JSON.stringify({ domain, title, text });
}

/** 解析响应为五维标签对象：Triton 从 LABEL 张量里取 JSON 字符串再解析。 */
export function parseServiceResponse(url: string, raw: unknown): ServiceResponse {
  if (isTritonEndpoint(url)) {
    const outputs = TritonResponseSchema.parse(raw).outputs;
    const label = outputs.find((o) => o.name === 'LABEL') ?? outputs[0];
    return ServiceResponseSchema.parse(JSON.parse(label.data[0]));
  }
  return ServiceResponseSchema.parse(raw);
}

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

let resolvedClassifierUrl: string | null = null;
/**
 * 预解析分类服务主机名为 IP 直连：proxychains 的 proxy_dns 会劫持 getaddrinfo，
 * 把内网服务名（如 compose 网络里的 qwen-classifier）送去远端解析导致连不上；
 * resolve4 走 c-ares（不经 getaddrinfo），能用容器内 DNS 正常解析，解出的内网 IP
 * 命中 proxychains localnet 直连。IP/localhost 不处理；解析失败保持原 URL。
 */
async function classifierUrl(): Promise<string> {
  if (resolvedClassifierUrl) return resolvedClassifierUrl;
  const u = new URL(settings.QWEN_CLASSIFIER_URL);
  if (u.hostname !== 'localhost' && !isIP(u.hostname)) {
    try {
      const [ip] = await resolve4(u.hostname);
      if (ip) u.hostname = ip;
    } catch {
      // 解析失败 → 保持原主机名，交给常规 DNS
    }
  }
  resolvedClassifierUrl = u.toString();
  return resolvedClassifierUrl;
}

/** 调本地 Qwen4B 分类服务给单页打标；服务不可达/响应非法时抛错（由调用方 catch）。 */
export async function classifyPageViaQwen(input: QwenClassifyInput): Promise<PageLabel> {
  const url = await classifierUrl();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (settings.QWEN_API_KEY) headers.Authorization = `Bearer ${settings.QWEN_API_KEY}`;
  const payload = buildRequestBody(
    url,
    input.domain ?? '',
    input.title ?? '',
    sanitizeUnicode(composeText(input.title, input.text ?? '')),
  );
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
  return toPageLabel(parseServiceResponse(url, raw));
}
