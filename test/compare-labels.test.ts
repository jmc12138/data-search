import { describe, expect, it } from 'vitest';
import { compareRows, normalizeEntityName } from '../src/compare-labels.js';

const base = {
  is_asset: true,
  asset_type: 'software',
  is_discovery: false,
  discovery_type: null,
  role: 'code_repo',
  entity_name: 'OpenWebRX',
  evidence: 'repo',
} as const;

describe('dual-provider comparison', () => {
  it('computes per-field and exact agreement only on paired rows', () => {
    const report = compareRows([
      { url_hash: '1', url: 'https://a', title: 'a', text: 'a', glm: base, deepseek: base },
      { url_hash: '2', url: 'https://b', title: 'b', text: 'b', glm: base, deepseek: { ...base, role: 'vendor_page' } },
      { url_hash: '3', url: 'https://c', title: 'c', text: 'c', glm: base, deepseek: null },
    ]);
    expect(report.paired).toBe(2);
    expect(report.fields.role.rate).toBe(0.5);
    expect(report.fields.is_asset.rate).toBe(1);
    expect(report.exact_five.rate).toBe(0.5);
    expect(report.missing_deepseek).toBe(1);
  });

  it('normalizes entity names before comparison', () => {
    expect(normalizeEntityName(' Open-WebRX ')).toBe(normalizeEntityName('openwebrx'));
  });
});
