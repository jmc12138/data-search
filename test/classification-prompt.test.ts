import { describe, expect, it } from 'vitest';
import {
  CLASSIFICATION_SYSTEM_PROMPT,
  buildUserContent,
  normalizeModelLabelOutput,
  providerConcurrency,
} from '../src/classify.js';

describe('new classification prompt contract', () => {
  it('uses asset/discovery/role fields and removes legacy facets', () => {
    expect(CLASSIFICATION_SYSTEM_PROMPT).toContain('is_asset');
    expect(CLASSIFICATION_SYSTEM_PROMPT).toContain('asset_type');
    expect(CLASSIFICATION_SYSTEM_PROMPT).toContain('is_discovery');
    expect(CLASSIFICATION_SYSTEM_PROMPT).toContain('discovery_type');
    expect(CLASSIFICATION_SYSTEM_PROMPT).toContain('role');
    expect(CLASSIFICATION_SYSTEM_PROMPT).not.toContain('qwl_layers');
    expect(CLASSIFICATION_SYSTEM_PROMPT).not.toContain('seed_value');
    expect(CLASSIFICATION_SYSTEM_PROMPT).not.toContain('signal_domains');
  });

  it('includes body and outbound link evidence', () => {
    const content = buildUserContent('example.com', 'Title', 'Body', { count: 2, anchors: ['A', 'B'] });
    expect(content).toContain('正文节选');
    expect(content).toContain('共 2 条');
    expect(content).toContain('A | B');
  });

  it('normalizes blog page role to article', () => {
    expect(normalizeModelLabelOutput({ role: 'blog', discovery_type: 'blog' })).toEqual({
      role: 'article',
      discovery_type: 'blog',
    });
  });

  it('uses independent provider concurrency defaults and overrides', () => {
    const defaults = { concurrency: null, glmConcurrency: null, deepseekConcurrency: null };
    expect(providerConcurrency('glm-5.2', defaults)).toBe(5);
    expect(providerConcurrency('deepseek-pro', defaults)).toBe(500);
    expect(providerConcurrency('glm-5.2', { ...defaults, glmConcurrency: 3 })).toBe(3);
    expect(providerConcurrency('deepseek-pro', { ...defaults, deepseekConcurrency: 120 })).toBe(120);
    expect(providerConcurrency('qwen4b', defaults)).toBe(32);
    expect(providerConcurrency('qwen4b', { ...defaults, concurrency: 4 })).toBe(4);
  });
});
