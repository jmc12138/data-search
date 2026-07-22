import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { JsonValue } from '../../src/domain/errors.js';
import {
  RESOURCE_KINDS,
  artifactSchema,
  createArtifact,
  documentSchema,
  factBatchSchema,
  resourceSchema,
  type Artifact,
} from '../../src/domain/resources.js';

const RESOURCE_ID = 'resource_01J00000000000000000000000';
const ARTIFACT_ID = 'artifact_01J00000000000000000000000';
const DOCUMENT_ID = 'document_01J00000000000000000000000';
const COLLECTED_AT = '2026-07-23T01:02:03.000Z';

function acceptsJsonValue(_value: JsonValue): void {}

const commonResource = {
  schemaVersion: 1 as const,
  resourceId: RESOURCE_ID,
  discoveredAt: COLLECTED_AT,
  source: { kind: 'seed', key: 'seed:qrz-links' },
  metadata: {},
};

describe('通用资源模型', () => {
  it('四类 Resource 使用各自定位结构和 canonical key', () => {
    const resources = [
      {
        ...commonResource,
        kind: 'url',
        canonicalKey: 'url:https://example.com/manual?a=1',
        locator: { url: 'https://example.com/manual?a=1' },
      },
      {
        ...commonResource,
        kind: 'file',
        canonicalKey: 'file:sha256:manual-v1',
        locator: { path: '/imports/qrz_links.csv' },
      },
      {
        ...commonResource,
        kind: 'repository',
        canonicalKey: 'repo:github:openai/codex@main',
        locator: { host: 'github.com', owner: 'openai', name: 'codex', ref: 'main' },
      },
      {
        ...commonResource,
        kind: 'api-endpoint',
        canonicalKey: 'api:GET:https://example.com/v1/items',
        locator: { method: 'GET', url: 'https://example.com/v1/items' },
      },
    ];

    const parsed = resources.map((resource) => resourceSchema.parse(resource));

    expect(parsed.map((resource) => resource.kind)).toEqual(RESOURCE_KINDS);
    expect(new Set(parsed.map((resource) => resource.canonicalKey)).size).toBe(4);
    expect(resourceSchema.safeParse({ ...resources[0], locator: { path: '/wrong' } }).success).toBe(
      false,
    );
  });

  it('Artifact 在创建后根对象和嵌套元数据都不可变', () => {
    const input = {
      schemaVersion: 1,
      artifactId: ARTIFACT_ID,
      resourceId: RESOURCE_ID,
      contentHash: `sha256:${'a'.repeat(64)}`,
      mediaType: 'text/html',
      byteLength: 128,
      storageKey: 'artifacts/aa/content.html',
      collectedAt: COLLECTED_AT,
      metadata: { response: { status: 200 } },
    } as const;
    const artifact: Artifact = createArtifact(input);
    const parsedByPublicSchema = artifactSchema.parse(input);
    acceptsJsonValue(artifact);

    expect(parsedByPublicSchema).toEqual(artifact);
    expect(Object.isFrozen(parsedByPublicSchema)).toBe(true);
    expect(Object.isFrozen(parsedByPublicSchema.metadata)).toBe(true);
    expect(Object.isFrozen(artifact)).toBe(true);
    expect(Object.isFrozen(artifact.metadata)).toBe(true);
    expect(Object.isFrozen((artifact.metadata as { response: object }).response)).toBe(true);
    expect(() => {
      (artifact as unknown as { mediaType: string }).mediaType = 'application/json';
    }).toThrow(TypeError);
    expect(() => {
      (artifact.metadata as { response: { status: number } }).response.status = 500;
    }).toThrow(TypeError);
    if (false) {
      // @ts-expect-error Artifact 字段在类型层也不可变
      artifact.mediaType = 'application/json';
    }
  });

  it('Document 和 FactBatch 保留可追踪关系并校验事实置信度', () => {
    const document = documentSchema.parse({
      schemaVersion: 1,
      documentId: DOCUMENT_ID,
      artifactId: ARTIFACT_ID,
      parser: { name: 'html-readability', version: '1.0.0' },
      title: '设备清单',
      text: '公开页面列出了接收机型号。',
      links: ['https://example.com/evidence'],
      mediaType: 'text/html',
      language: 'zh-CN',
      metadata: { sectionCount: 1 },
      createdAt: COLLECTED_AT,
    });
    const factBatch = factBatchSchema.parse({
      schemaVersion: 1,
      documentId: document.documentId,
      extractor: { name: 'equipment', version: '1.0.0' },
      facts: [
        {
          kind: 'radio-equipment',
          canonicalKey: 'radio-equipment:example:rx-1',
          value: { manufacturer: 'Example', model: 'RX-1' },
          confidence: 0.9,
          evidence: [{ quote: 'Example RX-1', locator: 'p:nth-of-type(2)' }],
        },
      ],
      createdAt: COLLECTED_AT,
    });

    expect(factBatch.documentId).toBe(document.documentId);
    expect(factBatch.facts[0]?.confidence).toBe(0.9);
    expect(
      factBatchSchema.safeParse({
        ...factBatch,
        facts: [{ ...factBatch.facts[0], confidence: 1.1 }],
      }).success,
    ).toBe(false);
  });

  it('resource-v1 JSON Schema 与运行时模型暴露相同对象和资源种类', () => {
    const contract = JSON.parse(
      readFileSync('contracts/next/resources/resource-v1.schema.json', 'utf8'),
    ) as {
      oneOf: Array<{ $ref: string }>;
      $defs: Record<
        string,
        {
          oneOf?: Array<{ properties: { kind: { const: string } } }>;
          required?: string[];
          additionalProperties?: boolean;
        }
      >;
    };

    expect(contract.oneOf.map((entry) => entry.$ref)).toEqual([
      '#/$defs/resource',
      '#/$defs/artifact',
      '#/$defs/document',
      '#/$defs/factBatch',
    ]);
    expect(contract.$defs.resource?.oneOf?.map((entry) => entry.properties.kind.const)).toEqual(
      RESOURCE_KINDS,
    );
    expect(contract.$defs.artifact?.required).toEqual([
      'schemaVersion',
      'artifactId',
      'resourceId',
      'contentHash',
      'mediaType',
      'byteLength',
      'storageKey',
      'collectedAt',
      'metadata',
    ]);
    expect(contract.$defs.document?.additionalProperties).toBe(false);
    expect(contract.$defs.factBatch?.additionalProperties).toBe(false);
  });
});
