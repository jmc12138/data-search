import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { normalizeEntityName } from '../core/taxonomy.js';

export function normalizePublishedUrl(value: string): string {
  const raw = value.trim();
  try {
    const url = new URL(raw);
    url.hash = '';
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    if ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) {
      url.port = '';
    }
    const params = [...url.searchParams.entries()].sort(([left], [right]) => left.localeCompare(right));
    url.search = '';
    for (const [key, item] of params) url.searchParams.append(key, item);
    return url.toString();
  } catch {
    return raw.toLowerCase();
  }
}

export function entityNaturalKey(kind: string, canonical: string): string {
  return `${kind.trim().toLowerCase()}:${normalizeEntityName(canonical)}`;
}

export function instanceNaturalKey(input: {
  url?: string | null;
  host?: string | null;
  port?: number | null;
  instanceId?: string | null;
}): string {
  if (input.url?.trim()) return `url:${normalizePublishedUrl(input.url)}`;
  const host = input.host?.trim().toLowerCase();
  if (host && input.port != null && Number.isInteger(input.port) && input.port > 0 && input.port <= 65535) {
    return `endpoint:${host}:${input.port}`;
  }
  if (input.instanceId?.trim()) return `source:${input.instanceId.trim()}`;
  return 'weak:unknown';
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]),
  );
}

export function stableContentHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

export function sourcePathFingerprint(path: string): string {
  return createHash('sha256').update(resolve(path).normalize()).digest('hex');
}
