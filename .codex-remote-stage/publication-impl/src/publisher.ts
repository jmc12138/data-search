import { resolve } from 'node:path';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { isMainModule } from './main-module.js';
import { runCommand } from './application/command-runner.js';
import { closeDatabase, openWritableDatabase } from './storage/database.js';
import { bootstrapSource } from './publication/bootstrap.js';
import { findMissingPublicationEvents, repairMissingPublicationEvents } from './publication/consistency.js';
import { logPublicationBootstrap } from './publication/log.js';
import { publishOnce, publishUntilDrained, type PublishResult } from './publication/publisher.js';

export interface PublisherArgs {
  sourceDb: string;
  targetDb: string;
  sourceId: string;
  displayName: string;
  batchSize: number;
  intervalSeconds: number;
  once: boolean;
  drain: boolean;
  bootstrap: boolean;
  dryRun: boolean;
  snapshotPath?: string;
  consistencyCheck: boolean;
}

export function parsePublisherArgs(argv: string[]): PublisherArgs {
  const args: Partial<PublisherArgs> = {
    batchSize: 500,
    intervalSeconds: 600,
    once: false,
    drain: false,
    bootstrap: false,
    dryRun: false,
    consistencyCheck: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--source-db') args.sourceDb = parseRequiredString(argv[++i], '--source-db');
    else if (token === '--target-db') args.targetDb = parseRequiredString(argv[++i], '--target-db');
    else if (token === '--source-id') args.sourceId = parseRequiredString(argv[++i], '--source-id');
    else if (token === '--display-name') args.displayName = parseRequiredString(argv[++i], '--display-name');
    else if (token === '--batch-size') args.batchSize = parseNonNegInt(argv[++i], '--batch-size');
    else if (token === '--interval-seconds') args.intervalSeconds = parseNonNegInt(argv[++i], '--interval-seconds');
    else if (token === '--snapshot') args.snapshotPath = parseRequiredString(argv[++i], '--snapshot');
    else if (token === '--once') args.once = true;
    else if (token === '--drain') args.drain = true;
    else if (token === '--bootstrap') args.bootstrap = true;
    else if (token === '--dry-run') args.dryRun = true;
    else if (token === '--consistency-check') args.consistencyCheck = true;
    else throw new ArgError(`未知参数: ${token}`);
  }
  for (const [key, flag] of [['sourceDb', '--source-db'], ['targetDb', '--target-db'], ['sourceId', '--source-id'], ['displayName', '--display-name']] as const) {
    if (!args[key]) throw new ArgError(`${flag} 必填`);
  }
  if (resolve(args.sourceDb as string) === resolve(args.targetDb as string)) throw new ArgError('--source-db 与 --target-db 必须指向不同文件');
  if (!(args.batchSize as number)) throw new ArgError('--batch-size 必须大于 0');
  if (!(args.intervalSeconds as number)) throw new ArgError('--interval-seconds 必须大于 0');
  if (args.bootstrap && !args.snapshotPath) throw new ArgError('--bootstrap 必须同时指定 --snapshot');
  return args as PublisherArgs;
}

async function runOne(args: PublisherArgs): Promise<PublishResult> {
  return publishOnce({ sourceDbPath: args.sourceDb, targetDbPath: args.targetDb, sourceId: args.sourceId, displayName: args.displayName, batchSize: args.batchSize, dryRun: args.dryRun });
}

export async function runPublisher(args: PublisherArgs): Promise<void> {
  if (args.bootstrap) {
    const result = await bootstrapSource({ sourceDbPath: args.sourceDb, targetDbPath: args.targetDb, snapshotPath: args.snapshotPath as string, sourceId: args.sourceId, displayName: args.displayName, dryRun: args.dryRun });
    logPublicationBootstrap(result);
    if (result.status !== 'done' && result.status !== 'dry_run') throw new Error(`bootstrap failed: ${result.errorClass ?? result.status}`);
    return;
  }
  if (args.consistencyCheck) {
    const source = openWritableDatabase(args.sourceDb, { rebuildDerived: false });
    try {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const missing = findMissingPublicationEvents(source, since);
      const repaired = repairMissingPublicationEvents(source, missing);
      console.log(`[publication.consistency] ${JSON.stringify({ scanned_since: since, missing: missing.length, repaired })}`);
    } finally {
      closeDatabase(source);
    }
  }
  if (args.once) {
    const results = args.drain
      ? await publishUntilDrained({ sourceDbPath: args.sourceDb, targetDbPath: args.targetDb, sourceId: args.sourceId, displayName: args.displayName, batchSize: args.batchSize, dryRun: args.dryRun })
      : [await runOne(args)];
    if (results.some((result) => result.status === 'failed')) throw new Error('publisher failed');
    return;
  }
  let stopping = false;
  const stop = (): void => { stopping = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  while (!stopping) {
    await runOne(args);
    if (stopping) break;
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, args.intervalSeconds * 1000));
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  await runPublisher(parsePublisherArgs(argv));
}

if (isMainModule(import.meta.url)) void runCommand(main);
