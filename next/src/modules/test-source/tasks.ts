import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { TaskDefinition } from '../../application/modules.js';
import {
  idBrand,
  type ArtifactId,
  type DocumentId,
  type Instant,
  type ResourceId,
} from '../../domain/ids.js';
import {
  artifactSchema,
  createArtifact,
  documentSchema,
  resourceSchema,
} from '../../domain/resources.js';

export const TEST_SOURCE_TASK_KINDS = Object.freeze({
  discover: 'test-source.discover',
  fetch: 'test-source.fetch',
  parse: 'test-source.parse',
  afterDocument: 'test-source.after-document',
} as const);

export interface TestSourceOptions {
  readonly resourceId: ResourceId;
  readonly artifactId: ArtifactId;
  readonly documentId: DocumentId;
  readonly now: Instant;
}

const nonBlankString = z.string().min(1).regex(/\S/);
const documentIdSchema = z.string().regex(/^document_[0-9A-HJKMNP-TV-Z]{26}$/);
const retryPolicy = Object.freeze({
  maxAttempts: 1,
  baseDelayMs: 0,
  maxDelayMs: 0,
  jitterRatio: 0,
});

const discoverPayloadSchema = z
  .object({
    sourceKey: nonBlankString,
    url: z.string().url(),
    content: z.string(),
    mediaType: nonBlankString,
  })
  .strict();

export const testSourceDiscoverResultSchema = z
  .object({
    resource: resourceSchema,
    content: z.string(),
    mediaType: nonBlankString,
  })
  .strict();

const fetchPayloadSchema = testSourceDiscoverResultSchema;

export const testSourceFetchResultSchema = z
  .object({
    artifact: artifactSchema,
    content: z.string(),
  })
  .strict();

const parsePayloadSchema = testSourceFetchResultSchema;

export const testSourceParseResultSchema = z
  .object({
    document: documentSchema,
  })
  .strict();

const afterDocumentSchema = z.object({ documentId: documentIdSchema }).strict();

function canonicalUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.hash = '';
  return url.toString();
}

export function createTestSourceTasks(
  options: TestSourceOptions,
): readonly TaskDefinition<unknown, unknown>[] {
  const config = Object.freeze({ ...options });
  const discoverTask: TaskDefinition<
    z.output<typeof discoverPayloadSchema>,
    z.output<typeof testSourceDiscoverResultSchema>
  > = {
    kind: TEST_SOURCE_TASK_KINDS.discover,
    payloadVersion: 1,
    payloadSchema: discoverPayloadSchema,
    resultSchema: testSourceDiscoverResultSchema,
    resourceClass: 'network-static',
    retryPolicy,
    idempotencyKey: (payload) => `test-source:${payload.sourceKey}`,
    handle: async (_context, payload) => {
      const url = canonicalUrl(payload.url);
      const resource = resourceSchema.parse({
        schemaVersion: 1,
        resourceId: config.resourceId,
        kind: 'url',
        canonicalKey: `url:${url}`,
        locator: { url },
        discoveredAt: config.now,
        source: { kind: 'test-source', key: payload.sourceKey },
        metadata: {},
      });
      return { resource, content: payload.content, mediaType: payload.mediaType };
    },
    next: (result) => [
      {
        taskKind: TEST_SOURCE_TASK_KINDS.fetch,
        payloadVersion: 1,
        subjectKey: result.resource.canonicalKey,
        payload: {
          resource: result.resource,
          content: result.content,
          mediaType: result.mediaType,
        },
      },
    ],
  };

  const fetchTask: TaskDefinition<
    z.output<typeof fetchPayloadSchema>,
    z.output<typeof testSourceFetchResultSchema>
  > = {
    kind: TEST_SOURCE_TASK_KINDS.fetch,
    payloadVersion: 1,
    payloadSchema: fetchPayloadSchema,
    resultSchema: testSourceFetchResultSchema,
    resourceClass: 'network-static',
    retryPolicy,
    idempotencyKey: (payload) => payload.resource.canonicalKey,
    handle: async (_context, payload) => {
      const bytes = Buffer.from(payload.content, 'utf8');
      const digest = createHash('sha256').update(bytes).digest('hex');
      const artifact = createArtifact({
        schemaVersion: 1,
        artifactId: config.artifactId,
        resourceId: payload.resource.resourceId,
        contentHash: `sha256:${digest}`,
        mediaType: payload.mediaType,
        byteLength: bytes.byteLength,
        storageKey: `memory:${digest}`,
        collectedAt: config.now,
        metadata: { adapter: 'test-source' },
      });
      return { artifact, content: payload.content };
    },
    next: (result) => [
      {
        taskKind: TEST_SOURCE_TASK_KINDS.parse,
        payloadVersion: 1,
        subjectKey: result.artifact.contentHash,
        payload: { artifact: result.artifact, content: result.content },
      },
    ],
  };

  const parseTask: TaskDefinition<
    z.output<typeof parsePayloadSchema>,
    z.output<typeof testSourceParseResultSchema>
  > = {
    kind: TEST_SOURCE_TASK_KINDS.parse,
    payloadVersion: 1,
    payloadSchema: parsePayloadSchema,
    resultSchema: testSourceParseResultSchema,
    resourceClass: 'network-static',
    retryPolicy,
    idempotencyKey: (payload) => payload.artifact.contentHash,
    handle: async (_context, payload) => {
      const firstLine = payload.content.split(/\r?\n/, 1)[0]?.trim() ?? '';
      const document = documentSchema.parse({
        schemaVersion: 1,
        documentId: config.documentId,
        artifactId: payload.artifact.artifactId,
        parser: { name: 'test-source', version: '1.0.0' },
        title: firstLine || null,
        text: payload.content,
        links: [],
        mediaType: payload.artifact.mediaType,
        language: null,
        metadata: { parser: 'test-source' },
        createdAt: config.now,
      });
      return { document };
    },
    next: (result) => [
      {
        taskKind: TEST_SOURCE_TASK_KINDS.afterDocument,
        payloadVersion: 1,
        subjectKey: result.document.documentId,
        payload: { documentId: result.document.documentId },
      },
    ],
  };

  const afterDocumentTask: TaskDefinition<
    z.output<typeof afterDocumentSchema>,
    z.output<typeof afterDocumentSchema>
  > = {
    kind: TEST_SOURCE_TASK_KINDS.afterDocument,
    payloadVersion: 1,
    payloadSchema: afterDocumentSchema,
    resultSchema: afterDocumentSchema,
    resourceClass: 'network-static',
    retryPolicy,
    idempotencyKey: (payload) => payload.documentId,
    handle: async (_context, payload) => payload,
    next: () => [],
  };

  return Object.freeze([discoverTask, fetchTask, parseTask, afterDocumentTask]);
}
