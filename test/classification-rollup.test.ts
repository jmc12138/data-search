import { describe, expect, it } from 'vitest';
import { aggregateDomainLabels } from '../src/classification/domain-rollup.js';

describe('aggregateDomainLabels', () => {
  it('aggregates booleans, sorted sets, page counts, and confidence by provider/domain', () => {
    const result = aggregateDomainLabels([
      {
        provider: 'glm-5.2',
        domain: 'example.com',
        is_asset: 0,
        asset_type: null,
        is_discovery: 1,
        discovery_type: 'directory',
        role: 'directory',
        entity_name: null,
        confidence: 0.8,
      },
      {
        provider: 'glm-5.2',
        domain: 'example.com',
        is_asset: 1,
        asset_type: 'software',
        is_discovery: 0,
        discovery_type: null,
        role: 'code_repo',
        entity_name: '  Example  ',
        confidence: 0.6,
      },
    ], '2026-01-01T00:00:00.000Z');

    expect(result).toEqual([{
      domain: 'example.com',
      provider: 'glm-5.2',
      pages: 2,
      is_asset: 1,
      asset_types: '["software"]',
      is_discovery: 1,
      discovery_types: '["directory"]',
      role_types: '["code_repo","directory"]',
      entity_names: '["Example"]',
      avg_confidence: 0.7,
      updated_at: '2026-01-01T00:00:00.000Z',
    }]);
  });

  it('keeps providers separate and ignores rows without a domain', () => {
    const base = {
      domain: 'example.com',
      is_asset: 0,
      asset_type: null,
      is_discovery: 0,
      discovery_type: null,
      role: null,
      entity_name: null,
      confidence: null,
    };
    const result = aggregateDomainLabels([
      { ...base, provider: 'glm-5.2' },
      { ...base, provider: 'deepseek-pro' },
      { ...base, provider: 'glm-5.2', domain: null },
    ]);
    expect(result).toHaveLength(2);
    expect(result.map((row) => row.provider).sort()).toEqual([
      'deepseek-pro',
      'glm-5.2',
    ]);
    expect(result.every((row) => row.avg_confidence === 0)).toBe(true);
  });
});
