import type { Instant } from '../../domain/ids.js';
import type { JsonValue } from '../../domain/errors.js';
import { canonicalizeSourceUrl, type SourceObservation } from '../web/source.js';

export interface SearchResult {
  readonly url: string;
  readonly title?: string | null;
  readonly snippet?: string | null;
}

export interface SearchObservationInput {
  readonly provider: string;
  readonly query: string;
  readonly discoveredAt: Instant;
  readonly results: readonly SearchResult[];
}

function optionalText(value: string | null | undefined): JsonValue {
  return value?.trim() || null;
}

export function observationsFromSearchResults(
  input: SearchObservationInput,
): readonly SourceObservation[] {
  if (!input.provider.trim() || !input.query.trim()) {
    throw new Error('provider 和 query 不能为空');
  }
  return Object.freeze(
    input.results.map((result, index) => {
      const rank = index + 1;
      const canonicalUrl = canonicalizeSourceUrl(result.url);
      return Object.freeze({
        kind: 'search' as const,
        key: `${input.provider}:${input.query}:${rank}`,
        url: canonicalUrl,
        discoveredAt: input.discoveredAt,
        metadata: {
          provider: input.provider,
          query: input.query,
          rank,
          title: optionalText(result.title),
          snippet: optionalText(result.snippet),
        },
      });
    }),
  );
}
