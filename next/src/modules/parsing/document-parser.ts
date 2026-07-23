import { createHash } from 'node:crypto';
import { AppError } from '../../domain/errors.js';
import { documentId, type DocumentId } from '../../domain/ids.js';
import type { Artifact, Document } from '../../domain/resources.js';

export interface DocumentParseInput {
  readonly artifact: Artifact;
  readonly body: Uint8Array;
  readonly sourceUrl?: string;
  readonly contentType?: string;
}

export interface DocumentParser {
  readonly name: string;
  readonly version: string;
  supports(artifact: Artifact): boolean;
  parse(input: DocumentParseInput, signal: AbortSignal): Promise<Document>;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function parserError(code: string, message: string, cause?: unknown): AppError {
  return new AppError({ code, message, retryable: false, cause });
}

export function requireParserVersion(version: string): string {
  const normalized = version.trim();
  if (!normalized) throw parserError('DOCUMENT_PARSER_CONFIG_INVALID', 'parser version 不能为空');
  return normalized;
}

export function stableDocumentId(
  artifact: Artifact,
  parser: Readonly<{ name: string; version: string }>,
): DocumentId {
  const digest = createHash('sha256')
    .update(`${artifact.artifactId}\0${parser.name}\0${parser.version}`, 'utf8')
    .digest();
  let bits = 0n;
  for (const byte of digest.subarray(0, 17)) bits = (bits << 8n) | BigInt(byte);
  let value = '';
  for (let index = 0; index < 26; index++) {
    value = CROCKFORD[Number(bits & 31n)] + value;
    bits >>= 5n;
  }
  return documentId(`document_${value}`);
}

export function validatedArtifactBody(artifact: Artifact, body: Uint8Array): Buffer {
  const bytes = Buffer.from(body);
  if (bytes.byteLength !== artifact.byteLength) {
    throw parserError(
      'ARTIFACT_BODY_LENGTH_MISMATCH',
      `artifact body 长度不匹配: expected ${artifact.byteLength}, actual ${bytes.byteLength}`,
    );
  }
  const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  if (contentHash !== artifact.contentHash) {
    throw parserError('ARTIFACT_BODY_HASH_MISMATCH', 'artifact body SHA-256 不匹配');
  }
  return bytes;
}

export function mediaTypeOf(value: string): string {
  return value.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream';
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException('操作已取消', 'AbortError');
  }
}

export async function awaitWithAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  onAbort?: () => void | Promise<void>,
): Promise<T> {
  throwIfAborted(signal);
  let onAbortHandler: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbortHandler = () => {
      reject(signal.reason ?? new DOMException('操作已取消', 'AbortError'));
      void Promise.resolve(onAbort?.()).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbortHandler, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbortHandler) signal.removeEventListener('abort', onAbortHandler);
  }
}
