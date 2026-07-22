import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXPECTED_FEATURE_IDS, loadFeatureMatrix } from '../tools/parity/feature-matrix.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>;
};

describe('A 功能矩阵', () => {
  it('固定功能集合完整且没有重复 ID', () => {
    const features = loadFeatureMatrix();
    const featureIds = features.map((item) => item.id);

    expect(featureIds.sort()).toEqual([...EXPECTED_FEATURE_IDS].sort());
    expect(new Set(featureIds).size).toBe(features.length);
    expect(features.every((item) => item.evidence.length > 0)).toBe(true);
  });

  it('覆盖 package.json 中所有 A 公共运行入口', () => {
    const features = loadFeatureMatrix();
    const entries = Object.entries(packageJson.scripts)
      .filter(([, command]) => /^(?:tsx\s+src\/|node\s+dist\/)/.test(command))
      .map(([name]) => `npm run ${name}`);

    for (const entry of entries) {
      expect(features.some((item) => item.legacyEntries.includes(entry)), entry).toBe(true);
    }
  });
});
