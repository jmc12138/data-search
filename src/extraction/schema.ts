import { z } from 'zod';

/** 实体类别，与注册表 entities.kind 对齐。 */
export const ENTITY_KINDS = [
  'software',
  'implementation',
  'protocol',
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
  .union([z.string(), z.null()])
  .transform((s) => (nonEmpty(s) ? s.trim() : null))
  .nullable()
  .catch(null);

export const assetSchema = z.object({
  name: cleanStr,
  canonical: optStr,
  asset_type: z.enum(['instance', 'software']).nullable().catch(null),
  vendor_or_org: optStr,
  version: optStr,
  instance_url: optStr,
  location: optStr,
  freq_bands: z.array(z.string()).catch([]),
  online_status: z.enum(['online', 'offline', 'unknown']).catch('unknown'),
  evidence: optStr,
});
export type ExtractedAsset = z.infer<typeof assetSchema>;

export const discoverySchema = z
  .object({
    discovery_type: z.enum(['forum', 'directory', 'blog']).nullable().catch(null),
    covers_software: z.array(z.string()).catch([]),
    covers_implementations: z.array(z.string()).catch([]),
    covers_business: z.array(z.string()).catch([]),
    covers_protocols: z.array(z.string()).catch([]),
    listed_count: z.number().int().nonnegative().catch(0),
    evidence: optStr,
  })
  .nullable()
  .catch(null);
export type ExtractedDiscovery = z.infer<typeof discoverySchema>;

export const mentionedEntitySchema = z.object({
  surface: cleanStr,
  canonical: optStr,
  kind: z.enum(ENTITY_KINDS).catch('software'),
  layer: z.enum(LAYERS).nullable().catch(null),
  role_in_page: z.enum(['subject', 'mentioned', 'dependency']).catch('mentioned'),
  confidence: z.number().min(0).max(1).catch(0.5),
});
export type MentionedEntity = z.infer<typeof mentionedEntitySchema>;

export const relatedUrlSchema = z.object({
  url: cleanStr,
  why: optStr,
});

export const extractionSchema = z.object({
  summary: optStr,
  primary_topic: optStr,
  language: optStr,
  assets: z.array(assetSchema).catch([]),
  discovery: discoverySchema,
  mentioned_entities: z.array(mentionedEntitySchema).catch([]),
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
