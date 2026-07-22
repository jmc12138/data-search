import { z } from 'zod';
import { idBrand, instant, type Instant } from './ids.js';
import type { JsonValue } from './errors.js';

const nonEmptyString = z.string().min(1).regex(/\S/).max(4096);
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

export const relationAssertionSchema = z
  .object({
    producerKey: nonEmptyString,
    subjectKey: nonEmptyString,
    predicate: nonEmptyString,
    objectKey: nonEmptyString,
    confidence: z.number().finite().min(0).max(1),
    evidence: jsonValueSchema,
    assertedAt: instantSchema,
  })
  .strict();

export type RelationAssertion = z.output<typeof relationAssertionSchema>;

export const relationProjectionSchema = z
  .object({
    subjectKey: nonEmptyString,
    predicate: nonEmptyString,
    objectKey: nonEmptyString,
    confidence: z.number().finite().min(0).max(1),
    sourceCount: z.number().int().positive(),
    updatedAt: instantSchema,
  })
  .strict();

export type RelationProjection = z.output<typeof relationProjectionSchema>;
