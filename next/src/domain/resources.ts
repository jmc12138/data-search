import { z } from 'zod';
import {
  artifactId,
  documentId,
  idBrand,
  instant,
  resourceId,
  type ArtifactId,
  type DocumentId,
  type Instant,
  type ResourceId,
} from './ids.js';
import type { JsonValue } from './errors.js';

export const RESOURCE_KINDS = ['url', 'file', 'repository', 'api-endpoint'] as const;

const ULID_BODY = '[0-9A-HJKMNP-TV-Z]{26}';
const resourceIdSchema = z
  .string()
  .regex(new RegExp(`^resource_${ULID_BODY}$`))
  .transform((value): ResourceId => resourceId(value));
const artifactIdSchema = z
  .string()
  .regex(new RegExp(`^artifact_${ULID_BODY}$`))
  .transform((value): ArtifactId => artifactId(value));
const documentIdSchema = z
  .string()
  .regex(new RegExp(`^document_${ULID_BODY}$`))
  .transform((value): DocumentId => documentId(value));
const instantSchema = z
  .string()
  .datetime({ offset: true })
  .transform((value): Instant => instant(value));

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
);
const metadataSchema = z.record(jsonValueSchema);
const nonEmptyString = z.string().min(1).regex(/\S/);

const sourceSchema = z
  .object({
    kind: nonEmptyString,
    key: nonEmptyString,
  })
  .strict();

const commonResourceShape = {
  schemaVersion: z.literal(1),
  resourceId: resourceIdSchema,
  canonicalKey: nonEmptyString.max(4096),
  discoveredAt: instantSchema,
  source: sourceSchema,
  metadata: metadataSchema,
};

const urlResourceSchema = z
  .object({
    ...commonResourceShape,
    kind: z.literal('url'),
    locator: z.object({ url: z.string().url() }).strict(),
  })
  .strict();

const fileResourceSchema = z
  .object({
    ...commonResourceShape,
    kind: z.literal('file'),
    locator: z.object({ path: nonEmptyString }).strict(),
  })
  .strict();

const repositoryResourceSchema = z
  .object({
    ...commonResourceShape,
    kind: z.literal('repository'),
    locator: z
      .object({
        host: nonEmptyString,
        owner: nonEmptyString,
        name: nonEmptyString,
        ref: nonEmptyString.optional(),
      })
      .strict(),
  })
  .strict();

const apiEndpointResourceSchema = z
  .object({
    ...commonResourceShape,
    kind: z.literal('api-endpoint'),
    locator: z
      .object({
        method: z.string().regex(/^[A-Z]+$/),
        url: z.string().url(),
      })
      .strict(),
  })
  .strict();

export const resourceSchema = z.discriminatedUnion('kind', [
  urlResourceSchema,
  fileResourceSchema,
  repositoryResourceSchema,
  apiEndpointResourceSchema,
]);

export type Resource = z.output<typeof resourceSchema>;

const artifactObjectSchema = z
  .object({
    schemaVersion: z.literal(1),
    artifactId: artifactIdSchema,
    resourceId: resourceIdSchema,
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    mediaType: nonEmptyString,
    byteLength: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    storageKey: nonEmptyString,
    collectedAt: instantSchema,
    metadata: metadataSchema,
  })
  .strict();

type Primitive = null | undefined | string | number | boolean | bigint | symbol;

type DeepReadonly<T> = T extends Primitive
  ? T
  : T extends (...args: never[]) => unknown
    ? T
  : T extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

export type Artifact = DeepReadonly<z.output<typeof artifactObjectSchema>>;

function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

export const artifactSchema = artifactObjectSchema.transform(
  (artifact): Artifact => deepFreeze(artifact),
);

export function createArtifact(input: z.input<typeof artifactSchema>): Artifact {
  return artifactSchema.parse(input);
}

const componentVersionSchema = z
  .object({
    name: nonEmptyString,
    version: nonEmptyString,
  })
  .strict();

export const documentSchema = z
  .object({
    schemaVersion: z.literal(1),
    documentId: documentIdSchema,
    artifactId: artifactIdSchema,
    parser: componentVersionSchema,
    title: nonEmptyString.nullable(),
    text: z.string(),
    links: z.array(z.string().url()),
    mediaType: nonEmptyString,
    language: z
      .string()
      .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
      .nullable(),
    metadata: metadataSchema,
    createdAt: instantSchema,
  })
  .strict();

export type Document = z.output<typeof documentSchema>;

const evidenceSchema = z
  .object({
    quote: nonEmptyString.optional(),
    locator: nonEmptyString.optional(),
  })
  .strict()
  .refine((evidence) => evidence.quote !== undefined || evidence.locator !== undefined, {
    message: '证据必须包含 quote 或 locator',
  });

export const factSchema = z
  .object({
    kind: nonEmptyString,
    canonicalKey: nonEmptyString.max(4096),
    value: jsonValueSchema,
    confidence: z.number().finite().min(0).max(1),
    evidence: z.array(evidenceSchema).min(1),
  })
  .strict();

export const factBatchSchema = z
  .object({
    schemaVersion: z.literal(1),
    documentId: documentIdSchema,
    extractor: componentVersionSchema,
    facts: z.array(factSchema),
    createdAt: instantSchema,
  })
  .strict();

export type FactBatch = z.output<typeof factBatchSchema>;
