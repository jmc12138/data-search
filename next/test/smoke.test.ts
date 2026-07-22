import { describe, expect, it } from 'vitest';
import { NEXT_ARCHITECTURE } from '../src/architecture.js';

describe('B 工程 smoke', () => {
  it('使用独立源码、构建输出和数据库边界', () => {
    expect(NEXT_ARCHITECTURE).toEqual({
      sourceRoot: 'next/src',
      outputRoot: 'dist-next',
      databasePath: 'data/next/crawl.db',
      legacyRuntimeImportsAllowed: false,
    });
  });
});
