import { describe, expect, it } from 'vitest';
import { loadFeatureMatrix } from '../tools/parity/feature-matrix.js';
import { loadCliCases, runCliCase } from '../tools/parity/cli-contract.js';

describe('A CLI contract', () => {
  const cases = loadCliCases();

  it('每个公共 CLI 至少有正常和错误/help case', () => {
    const ids = loadFeatureMatrix()
      .filter((item) => item.surface === 'cli')
      .map((item) => item.id);

    for (const id of ids) {
      expect(cases.some((item) => item.featureId === id && item.role === 'normal'), id).toBe(true);
      expect(cases.some((item) => item.featureId === id && item.role === 'error-or-help'), id).toBe(true);
    }
  });

  it.each(cases)('$id', async (contractCase) => {
    expect(await runCliCase(contractCase)).toEqual(contractCase.expected);
  });
});
