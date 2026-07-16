import { describe, expect, it } from 'vitest';
import { ArgError } from '../src/args.js';
import { parseDatasetArgs } from '../src/build-dataset.js';
import { parseClassifyArgs } from '../src/classify.js';

describe('command argument parsers', () => {
  it('preserves classification defaults and provider-specific overrides', () => {
    const defaults = parseClassifyArgs([]);
    expect(defaults).toMatchObject({
      limit: 0,
      redo: false,
      concurrency: null,
      glmConcurrency: null,
      deepseekConcurrency: null,
      dryRun: false,
      random: false,
      rollupOnly: false,
      model: 'both',
    });
    const parsed = parseClassifyArgs([
      '--model', 'glm-5.2',
      '--concurrency', '4',
      '--glm-concurrency', '2',
      '--deepseek-concurrency', '7',
    ]);
    expect(parsed).toMatchObject({
      model: 'glm-5.2',
      concurrency: 4,
      glmConcurrency: 2,
      deepseekConcurrency: 7,
    });
  });

  it('preserves dataset defaults and budget overrides', () => {
    expect(parseDatasetArgs([])).toMatchObject({
      out: 'data/dataset',
      budget: 8000,
      valRatio: 10,
      seed: 42,
      limit: 0,
      noTokenizer: false,
      provider: 'consensus',
    });
    expect(parseDatasetArgs(['--budget', '512', '--no-tokenizer'])).toMatchObject({
      budget: 512,
      noTokenizer: true,
    });
  });

  it('accepts the local qwen4b provider', () => {
    expect(parseClassifyArgs(['--model', 'qwen4b']).model).toBe('qwen4b');
  });

  it('rejects invalid model and concurrency values', () => {
    expect(() => parseClassifyArgs(['--model', 'unknown'])).toThrow(ArgError);
    expect(() => parseClassifyArgs(['--concurrency', '0'])).toThrow(ArgError);
  });

  it('keeps the existing behavior of ignoring unknown options', () => {
    expect(parseClassifyArgs(['--unknown']).model).toBe('both');
    expect(parseDatasetArgs(['--unknown']).budget).toBe(8000);
  });
});
