import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadFeatureMatrix } from '../tools/parity/feature-matrix.js';
import {
  extractHttpRoutes,
  loadHttpCases,
  runHttpCase,
} from '../tools/parity/http-contract.js';

describe('A HTTP contract', () => {
  const cases = loadHttpCases();

  it('与 server.ts 的字面量路由集合完全一致', () => {
    const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    const routes = cases.map((item) => `${item.method} ${item.path}`).sort();

    expect(new Set(routes).size).toBe(cases.length);
    expect(routes).toEqual(extractHttpRoutes(source));
  });

  it('每个 HTTP 功能至少绑定一个路由 case', () => {
    const ids = loadFeatureMatrix()
      .filter((item) => item.surface === 'http')
      .map((item) => item.id);

    for (const id of ids) {
      expect(cases.some((item) => item.featureId === id), id).toBe(true);
    }
  });

  it.each(cases)('$id', async (contractCase) => {
    expect(await runHttpCase(contractCase)).toEqual(contractCase.expected);
  });
});
