import { describe, expect, it } from 'vitest';
import {
  entityNaturalKey,
  instanceNaturalKey,
  normalizePublishedUrl,
  sourcePathFingerprint,
  stableContentHash,
} from '../src/publication/keys.js';

describe('publication stable keys', () => {
  it('normalizes equivalent URLs and ignores fragments', () => {
    expect(normalizePublishedUrl('HTTPS://Example.TEST:443/path/?b=2&a=1#fragment')).toBe(
      'https://example.test/path/?a=1&b=2',
    );
  });

  it('builds entity and instance natural keys', () => {
    expect(entityNaturalKey('software', '  HydroNet ')).toBe('software:hydronet');
    expect(instanceNaturalKey({ url: 'https://Example.test:443/', host: 'ignored', port: 80 })).toBe(
      'url:https://example.test/',
    );
    expect(instanceNaturalKey({ url: null, host: 'Example.TEST', port: 443 })).toBe('endpoint:example.test:443');
    expect(instanceNaturalKey({ url: null, host: null, port: null, instanceId: 'source-instance' })).toBe(
      'source:source-instance',
    );
  });

  it('hashes stable JSON independent of object key insertion order', () => {
    expect(stableContentHash({ b: 2, a: 1 })).toBe(stableContentHash({ a: 1, b: 2 }));
    expect(stableContentHash({ a: 1 })).not.toBe(stableContentHash({ a: 2 }));
  });

  it('fingerprints source paths without returning the path', () => {
    const fingerprint = sourcePathFingerprint('/shared-data/run-underwater3/pipeline.db');
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint).not.toContain('run-underwater3');
  });
});
