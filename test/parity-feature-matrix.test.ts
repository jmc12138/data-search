import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXPECTED_FEATURE_IDS, loadFeatureMatrix } from '../tools/parity/feature-matrix.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>;
};
const repositoryRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));

function contractIds(relativePath: string): string[] {
  return (
    JSON.parse(readFileSync(resolve(repositoryRoot, relativePath), 'utf8')) as Array<{ id: string }>
  ).map((item) => item.id);
}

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

  it('每项 evidence 都指向已提交 case 或仓库文件', () => {
    const knownCaseIds = new Set([
      ...contractIds('contracts/parity/cli-cases.json'),
      ...contractIds('contracts/parity/http-cases.json'),
      ...contractIds('contracts/parity/provider-fixtures/manifest.json'),
    ]);
    const unresolved: string[] = [];

    for (const feature of loadFeatureMatrix()) {
      for (const evidence of feature.evidence) {
        const evidencePath = resolve(repositoryRoot, evidence);
        const isRepositoryPath =
          evidencePath.startsWith(`${repositoryRoot}${sep}`) && existsSync(evidencePath);
        if (!knownCaseIds.has(evidence) && !isRepositoryPath) {
          unresolved.push(`${feature.id}: ${evidence}`);
        }
      }
    }

    expect(unresolved).toEqual([]);
  });
});
