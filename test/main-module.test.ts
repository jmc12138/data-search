import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isMainModule } from '../src/main-module.js';
import { MIN_BODY_CHARS } from '../src/runtime-constants.js';

describe('isMainModule', () => {
  it('matches the executing file after path normalization', () => {
    const file = resolve('src/build-dataset.ts');
    expect(isMainModule(pathToFileURL(file).href, file)).toBe(true);
  });

  it('rejects imports and a missing argv entry', () => {
    const file = resolve('src/build-dataset.ts');
    expect(isMainModule(pathToFileURL(file).href, resolve('src/cli.ts'))).toBe(false);
    expect(isMainModule(pathToFileURL(file).href, undefined)).toBe(false);
  });

  it('keeps the shared body threshold stable', () => {
    expect(MIN_BODY_CHARS).toBe(80);
  });
});
