import { stableContentHash } from './keys.js';

export type MergeDecision =
  | { action: 'insert' | 'update'; reason: string }
  | { action: 'unchanged' | 'skip' | 'conflict'; reason: string };

type Row = Record<string, unknown>;

function isSuccessfulPage(row: Row | null): boolean {
  return row?.status === 'ok' && String(row.text ?? '').trim().length > 0;
}

function timeOf(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export function decidePageMerge(existing: Row | null, incoming: Row): MergeDecision {
  const incomingValid = isSuccessfulPage(incoming);
  if (!existing) return incomingValid ? { action: 'insert', reason: 'new_success' } : { action: 'skip', reason: 'invalid_source' };
  if (!incomingValid) return { action: 'skip', reason: 'invalid_source' };
  if (!isSuccessfulPage(existing)) return { action: 'update', reason: 'replace_invalid_target' };

  const incomingHash = incoming.content_hash || stableContentHash(incoming.text);
  const existingHash = existing.content_hash || stableContentHash(existing.text);
  if (incomingHash === existingHash) return { action: 'unchanged', reason: 'same_content' };
  const incomingAt = timeOf(incoming.fetched_at);
  const existingAt = timeOf(existing.fetched_at);
  if (incomingAt != null && existingAt != null && incomingAt < existingAt) {
    return { action: 'conflict', reason: 'stale_source' };
  }
  return { action: 'update', reason: 'new_success' };
}

export function decideTimestampedMerge(
  existing: Row | null,
  incoming: Row,
  businessTimeField: string,
): MergeDecision {
  if (!existing) return { action: 'insert', reason: 'new_record' };
  const incomingAt = timeOf(incoming[businessTimeField]);
  const existingAt = timeOf(existing[businessTimeField]);
  if (incomingAt != null && existingAt != null && incomingAt < existingAt) {
    return { action: 'conflict', reason: 'target_newer' };
  }
  if (incomingAt == null && existingAt != null) return { action: 'conflict', reason: 'target_newer' };
  if (stableContentHash(incoming) === stableContentHash(existing)) return { action: 'unchanged', reason: 'same_content' };
  return { action: 'update', reason: 'new_record' };
}

export function mergeNonEmptyFields(existing: Row, incoming: Row): Row {
  const merged = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (value == null || (typeof value === 'string' && value.trim() === '')) continue;
    merged[key] = value;
  }
  return merged;
}

export function summarizeForHistory(row: Row): string {
  const summary: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (['text', 'html', 'body', 'raw_html', 'raw_html_path', 'content'].includes(key)) continue;
    if (typeof value === 'string' && value.length > 4096) {
      summary[key] = `${value.slice(0, 256)}…[truncated]`;
      continue;
    }
    summary[key] = value;
  }
  if (row.text != null && summary.text_len == null) summary.text_len = String(row.text).length;
  return JSON.stringify(summary);
}
