export const idBrand: unique symbol = Symbol('data-search.id-brand');

export type Branded<T, Name extends string> = T & { readonly [idBrand]: Name };

export type RunId = Branded<string, 'RunId'>;
export type WorkId = Branded<string, 'WorkId'>;
export type AttemptId = Branded<string, 'AttemptId'>;
export type ResourceId = Branded<string, 'ResourceId'>;
export type ArtifactId = Branded<string, 'ArtifactId'>;
export type DocumentId = Branded<string, 'DocumentId'>;
export type EventId = Branded<string, 'EventId'>;
export type Instant = Branded<string, 'Instant'>;

const ULID_BODY = '[0-9A-HJKMNP-TV-Z]{26}';

function parsePrefixedId<Name extends string>(
  value: string,
  prefix: string,
  name: Name,
): Branded<string, Name> {
  const pattern = new RegExp(`^${prefix}${ULID_BODY}$`);
  if (!pattern.test(value)) throw new Error(`无效 ${name}，必须使用 ${prefix}<ULID>`);
  return value as Branded<string, Name>;
}

export const runId = (value: string): RunId => parsePrefixedId(value, 'run_', 'RunId');
export const workId = (value: string): WorkId => parsePrefixedId(value, 'work_', 'WorkId');
export const attemptId = (value: string): AttemptId =>
  parsePrefixedId(value, 'attempt_', 'AttemptId');
export const resourceId = (value: string): ResourceId =>
  parsePrefixedId(value, 'resource_', 'ResourceId');
export const artifactId = (value: string): ArtifactId =>
  parsePrefixedId(value, 'artifact_', 'ArtifactId');
export const documentId = (value: string): DocumentId =>
  parsePrefixedId(value, 'document_', 'DocumentId');
export const eventId = (value: string): EventId => parsePrefixedId(value, 'event_', 'EventId');

export function instant(value: string | Date): Instant {
  if (typeof value === 'string' && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw new Error(`无效 Instant，字符串必须包含时区: ${value}`);
  }
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`无效 Instant: ${String(value)}`);
  return date.toISOString() as Instant;
}

export function addMilliseconds(value: Instant, milliseconds: number): Instant {
  if (!Number.isSafeInteger(milliseconds)) throw new Error('milliseconds 必须是安全整数');
  return instant(new Date(Date.parse(value) + milliseconds));
}

export function compareInstants(left: Instant, right: Instant): -1 | 0 | 1 {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
