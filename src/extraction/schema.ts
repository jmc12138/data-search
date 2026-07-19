import { z } from 'zod';

/**
 * 实体类别。导航实体：软件(software)、协议(protocol)、硬件/设备(hardware)。
 * 硬件已升为一等实体（水听器/声学 modem/声呐/接收机等）。
 * 其余历史枚举值(org/service/product/implementation)保留以兼容旧数据与种子文件。
 */
export const ENTITY_KINDS = [
  'software',
  'protocol',
  'implementation',
  'hardware',
  'org',
  'service',
  'product',
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

/** 项目四层（器/网/链/云）。 */
export const LAYERS = ['器', '网', '链', '云'] as const;

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const cleanStr = z.string().transform((s) => s.trim());
const optStr = z
  .union([z.string(), z.number(), z.null()])
  .transform((s) => (s === null ? '' : String(s).trim()))
  .transform((s) => (nonEmpty(s) ? s : null))
  .nullable()
  .catch(null);
const optNum = z
  .union([z.number(), z.string(), z.null()])
  .transform((v) => {
    if (v === null) return null;
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    return Number.isFinite(n) ? n : null;
  })
  .nullable()
  .catch(null);

export const SOFTWARE_CATEGORIES = [
  'sdr_rx',
  'sdr_tx',
  '解码器',
  '框架',
  '仪表盘',
  '日志',
  '其他',
] as const;
export const PROTOCOL_CATEGORIES = ['数字语音', '数据链', '遥测', '定位', '图像', '时频', '其他'] as const;

/**
 * category 由「硬编码 enum」放宽为「自由字符串（受控词表在 categories 表校验/分组）」，
 * 让新领域（水声/潜艇…）能带自己的分类而不改代码。空值兜底 '其他'。
 */
const categoryStr = z
  .union([z.string(), z.null()])
  .transform((s) => (s === null ? '' : String(s).trim()))
  .transform((s) => (nonEmpty(s) ? s : '其他'))
  .catch('其他');

/** ① 软件（代码）。 */
export const softwareSchema = z.object({
  name: cleanStr,
  canonical: optStr,
  category: categoryStr,
  repo_url: optStr,
  homepage: optStr,
  vendor_or_org: optStr,
  license: optStr,
  lang: optStr,
  supported_protocols: z.array(z.string()).catch([]),
  runs_on_hardware: z.array(z.string()).catch([]),
  evidence: optStr,
});
export type ExtractedSoftware = z.infer<typeof softwareSchema>;

/** ② 协议。 */
export const protocolSchema = z.object({
  name: cleanStr,
  canonical: optStr,
  category: categoryStr,
  evidence: optStr,
});
export type ExtractedProtocol = z.infer<typeof protocolSchema>;

/** ①b 硬件/设备（水听器/声学 modem/声呐/接收机等，作为一等实体）。 */
export const hardwareSchema = z.object({
  name: cleanStr,
  canonical: optStr,
  category: categoryStr,
  vendor_or_org: optStr,
  homepage: optStr,
  evidence: optStr,
});
export type ExtractedHardware = z.infer<typeof hardwareSchema>;

/** 资产测绘指纹（供 FOFA/Shodan 找同类实例）。 */
export const fingerprintSchema = z
  .object({
    title: optStr,
    favicon_hash: optStr,
    server: optStr,
    path_sig: optStr,
  })
  .catch({ title: null, favicon_hash: null, server: null, path_sig: null });
export type Fingerprint = z.infer<typeof fingerprintSchema>;

/** ③ 资产（网络可达实例，必须归属某软件）。 */
export const assetSchema = z.object({
  software: optStr, // 所属软件 canonical
  endpoint: optStr, // scheme://host:port，必须可达
  host: optStr,
  port: optNum,
  ip: optStr,
  version: optStr,
  operator: optStr, // 运营者/呼号
  location: optStr,
  lat: optNum,
  lon: optNum,
  freq_bands: z.array(z.string()).catch([]),
  access: z.enum(['open', 'login', 'unknown']).catch('unknown'),
  online_status: z.enum(['online', 'offline', 'unknown']).catch('unknown'),
  fingerprint: fingerprintSchema,
  evidence: optStr,
});
export type ExtractedAsset = z.infer<typeof assetSchema>;

/** ④ 聚合站（列出大量实例的目录/地图/接收机列表）。 */
export const aggregatorSchema = z
  .object({
    agg_type: z.enum(['receiver_list', 'map', 'directory', 'forum']).catch('directory'),
    lists_software: z.array(z.string()).catch([]),
    listed_endpoints: z.array(z.string()).catch([]),
    listed_count: z.number().int().nonnegative().catch(0),
    evidence: optStr,
  })
  .nullable()
  .catch(null);
export type ExtractedAggregator = z.infer<typeof aggregatorSchema>;

export const relatedUrlSchema = z.object({
  url: cleanStr,
  why: optStr,
});

export const extractionSchema = z.object({
  page_class: z
    .enum(['software', 'asset_instance', 'aggregator', 'protocol', 'mixed', 'other'])
    .catch('other'),
  relevance: z.number().min(0).max(1).catch(0),
  summary: optStr,
  primary_topic: optStr,
  language: optStr,
  software: z.array(softwareSchema).catch([]),
  protocols: z.array(protocolSchema).catch([]),
  hardware: z.array(hardwareSchema).catch([]),
  assets: z.array(assetSchema).catch([]),
  aggregator: aggregatorSchema,
  // 领域维度（LLM 额外信号；规则分类器仍是回填/兜底的主力，见 src/domains.ts）
  primary_domain: optStr,
  domains: z.array(z.string()).catch([]),
  related_urls: z.array(relatedUrlSchema).catch([]),
  keywords: z.array(z.string()).catch([]),
  extraction_confidence: z.number().min(0).max(1).catch(0.5),
});
export type PageExtraction = z.infer<typeof extractionSchema>;

/** 宽松解析：容忍缺字段/多字段，失败返回 null（确定性跳过，不猜测）。 */
export function parseExtraction(value: unknown): PageExtraction | null {
  const r = extractionSchema.safeParse(value);
  return r.success ? r.data : null;
}
