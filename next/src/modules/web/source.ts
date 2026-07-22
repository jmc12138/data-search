import { createHash } from 'node:crypto';
import { AppError, type JsonValue } from '../../domain/errors.js';
import { resourceId, type Instant, type ResourceId } from '../../domain/ids.js';
import { resourceSchema, type Resource } from '../../domain/resources.js';

export const SOURCE_KINDS = ['seed', 'search', 'related', 'outlink'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface SourceObservation {
  readonly kind: SourceKind;
  readonly key: string;
  readonly url: string;
  readonly discoveredAt: Instant;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
  'msclkid',
  'ref',
  'referer',
  'ref_src',
  'sessionid',
  'sid',
]);
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function sourceError(code: string, message: string): never {
  throw new AppError({ code, message, retryable: false });
}

function requireNonBlank(value: string, field: string): void {
  if (!value.trim()) sourceError('SOURCE_INPUT_INVALID', `${field} 不能为空`);
}

export function canonicalizeSourceUrl(raw: string): string {
  requireNonBlank(raw, 'url');
  let url: URL;
  try {
    url = new URL(raw);
  } catch (cause) {
    throw new AppError({ code: 'SOURCE_URL_INVALID', message: `URL 无效: ${raw}`, retryable: false, cause });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    sourceError('SOURCE_URL_PROTOCOL_INVALID', `仅支持 HTTP(S) URL: ${raw}`);
  }
  url.hash = '';
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  const params = new URLSearchParams(url.searchParams);
  for (const key of [...params.keys()]) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) params.delete(key);
  }
  params.sort();
  url.search = params.toString() ? `?${params.toString()}` : '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

export function sourceResourceId(canonicalUrl: string): ResourceId {
  const digest = createHash('sha256').update(canonicalUrl, 'utf8').digest();
  let bits = 0n;
  for (const byte of digest.subarray(0, 17)) bits = (bits << 8n) | BigInt(byte);
  let value = '';
  for (let index = 0; index < 26; index++) {
    value = CROCKFORD[Number(bits & 31n)] + value;
    bits >>= 5n;
  }
  return resourceId(`resource_${value}`);
}

export function resourceFromSource(observation: SourceObservation): Resource {
  requireNonBlank(observation.key, 'source key');
  const canonicalUrl = canonicalizeSourceUrl(observation.url);
  return resourceSchema.parse({
    schemaVersion: 1,
    resourceId: sourceResourceId(canonicalUrl),
    kind: 'url',
    canonicalKey: `url:${canonicalUrl}`,
    locator: { url: canonicalUrl },
    discoveredAt: observation.discoveredAt,
    source: { kind: observation.kind, key: observation.key },
    metadata: observation.metadata ?? {},
  });
}
