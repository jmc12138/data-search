import { describe, expect, it } from 'vitest';
import { ArgError } from '../src/args.js';
import { parsePublisherArgs } from '../src/publisher.js';

describe('publisher CLI arguments', () => {
  const required = ['--source-db', '/shared/source.sqlite', '--target-db', '/shared/main.sqlite', '--source-id', 'source-1', '--display-name', 'Underwater'];

  it('parses one-shot and batching options', () => {
    const args = parsePublisherArgs([...required, '--once', '--drain', '--batch-size', '25', '--interval-seconds', '60']);
    expect(args).toMatchObject({ sourceDb: '/shared/source.sqlite', targetDb: '/shared/main.sqlite', sourceId: 'source-1', displayName: 'Underwater', once: true, drain: true, batchSize: 25, intervalSeconds: 60 });
  });

  it('requires all source identity fields and rejects same paths', () => {
    expect(() => parsePublisherArgs(['--source-db', '/same.db', '--target-db', '/same.db', '--source-id', 's', '--display-name', 'S'])).toThrow(ArgError);
    expect(() => parsePublisherArgs(['--source-db', '/source.db', '--target-db', '/target.db', '--source-id', 's'])).toThrow(ArgError);
  });

  it('requires a snapshot path for bootstrap and validates positive limits', () => {
    expect(() => parsePublisherArgs([...required, '--bootstrap'])).toThrow(ArgError);
    expect(() => parsePublisherArgs([...required, '--batch-size', '0'])).toThrow(ArgError);
    expect(() => parsePublisherArgs([...required, '--interval-seconds', '0'])).toThrow(ArgError);
    expect(parsePublisherArgs([...required, '--bootstrap', '--snapshot', '/tmp/source-backup.sqlite']).snapshotPath).toBe('/tmp/source-backup.sqlite');
  });

  it('allows bootstrap dry-run for a production-copy rehearsal', () => {
    expect(parsePublisherArgs([...required, '--bootstrap', '--dry-run', '--snapshot', '/tmp/source-backup.sqlite'])).toMatchObject({ bootstrap: true, dryRun: true });
  });
});
