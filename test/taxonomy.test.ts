import { describe, expect, it } from 'vitest';
import {
  ASSET_TYPES,
  DISCOVERY_TYPES,
  PAGE_ROLES,
  emptyPageLabel,
  isDrop,
  normalizePageLabel,
} from '../src/taxonomy.js';

describe('网站分类 taxonomy', () => {
  it('枚举与 docs/网站分类.md 一致', () => {
    expect(ASSET_TYPES).toEqual(['instance', 'software']);
    expect(DISCOVERY_TYPES).toEqual(['forum', 'directory', 'blog']);
    expect(PAGE_ROLES).toHaveLength(11);
    expect(PAGE_ROLES).toContain('vendor_page');
    expect(PAGE_ROLES).toContain('online_instance');
    expect(PAGE_ROLES).toContain('other');
  });

  it('false 维度清空对应类型和资产名', () => {
    expect(normalizePageLabel({
      is_asset: false,
      asset_type: 'software',
      is_discovery: false,
      discovery_type: 'blog',
      role: 'article',
      entity_name: '  GNU Radio  ',
      confidence: 0.8,
      evidence: 'x',
    })).toEqual({
      is_asset: false,
      asset_type: null,
      is_discovery: false,
      discovery_type: null,
      role: 'article',
      entity_name: null,
      confidence: 0.8,
      evidence: 'x',
    });
  });

  it('资产名去空白，drop 只由两个布尔维度派生', () => {
    const label = normalizePageLabel({
      is_asset: true,
      asset_type: 'instance',
      is_discovery: false,
      discovery_type: null,
      role: 'online_instance',
      entity_name: '  SatNOGS  ',
      confidence: 0.9,
      evidence: 'x',
    });
    expect(label.entity_name).toBe('SatNOGS');
    expect(isDrop(label)).toBe(false);
    expect(isDrop(emptyPageLabel())).toBe(true);
  });
});
