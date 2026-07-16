import { describe, expect, it } from 'vitest';
import { toPageLabel } from '../src/classification/qwen-classifier.js';

describe('Qwen4B 分类服务响应 → PageLabel', () => {
  it('映射完整五维标签，缺 confidence 记 1，实体名/证据由规则补', () => {
    const label = toPageLabel({
      is_asset: true,
      asset_type: 'instance',
      is_discovery: false,
      discovery_type: null,
      role: 'online_instance',
    });
    expect(label).toEqual({
      is_asset: true,
      asset_type: 'instance',
      is_discovery: false,
      discovery_type: null,
      role: 'online_instance',
      entity_name: null,
      confidence: 1,
      evidence: 'qwen4b 分类器',
    });
  });

  it('沿用服务给的 confidence', () => {
    const label = toPageLabel({ is_asset: false, is_discovery: false, confidence: 0.42 });
    expect(label.confidence).toBe(0.42);
  });

  it('父维为 false 时子维归 null（normalizePageLabel）', () => {
    const label = toPageLabel({
      is_asset: false,
      asset_type: 'instance',
      is_discovery: false,
      discovery_type: 'forum',
      role: 'other',
    });
    expect(label.asset_type).toBeNull();
    expect(label.discovery_type).toBeNull();
  });

  it('未知枚举值（不在 taxonomy 里）落回 null，不写脏标签', () => {
    const label = toPageLabel({
      is_asset: true,
      asset_type: 'not_a_type',
      is_discovery: true,
      discovery_type: 'wiki',
      role: 'made_up_role',
    });
    expect(label.asset_type).toBeNull();
    expect(label.discovery_type).toBeNull();
    expect(label.role).toBeNull();
  });
});
