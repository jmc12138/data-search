import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import { runConcurrent, tokenSnapshot, estimatedCostUsd } from './llm.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { applySchema } from './storage/schema.js';
import { isMainModule } from './main-module.js';
import { reexecWithProxychainsIfNeeded } from './proxychains.js';
import { MIN_BODY_CHARS } from './runtime-constants.js';
import { flashExtractor, type Extractor } from './extraction/extractor.js';
import { EntityRegistry } from './extraction/registry.js';
import { loadEntitySeeds } from './extraction/seed.js';

type DB = InstanceType<typeof Database>;

export interface ExtractArgs {
  db: string;
  limit: number;
  concurrency: number;
}

interface KeepPage {
  url_hash: string;
  domain: string | null;
  title: string | null;
  text: string | null;
}

/** 查未抽取的 keep 页（is_asset∨is_discovery、有实质正文）。 */
export function selectKeepPages(db: DB, limit: number): KeepPage[] {
  return db
    .prepare(
      `SELECT p.url_hash AS url_hash, p.domain AS domain, p.title AS title, p.text AS text
       FROM pages p
       JOIN page_labels l ON l.url_hash = p.url_hash
       WHERE p.status = 'ok'
         AND (l.is_asset = 1 OR l.is_discovery = 1)
         AND p.text IS NOT NULL AND length(trim(p.text)) >= ?
         AND p.url_hash NOT IN (SELECT url_hash FROM page_extractions)
       GROUP BY p.url_hash
       LIMIT ?`,
    )
    .all(MIN_BODY_CHARS, limit) as KeepPage[];
}

export async function runExtract(args: ExtractArgs, extractor: Extractor = flashExtractor()): Promise<{ done: number; failed: number }> {
  const db = new Database(args.db);
  db.pragma('busy_timeout = 5000');
  applySchema(db);
  const registry = new EntityRegistry(db);
  registry.seed(loadEntitySeeds());

  const pages = selectKeepPages(db, args.limit);
  console.log(pc.bold(`\n=== extract (${extractor.model}) ===`));
  console.log(`待抽取 keep 页 ${pages.length} | 实体注册表现有 ${registry.entityCount()} 条`);
  if (!pages.length) {
    db.close();
    return { done: 0, failed: 0 };
  }

  let done = 0;
  let failed = 0;
  await runConcurrent(
    pages.map((p) => async () => {
      try {
        const ext = await extractor.extract(p);
        if (!ext) {
          failed++;
          return;
        }
        const r = registry.saveExtraction(p.url_hash, ext, extractor.model);
        done++;
        console.log(pc.dim(`  ✓ ${p.domain ?? p.url_hash}: +${r.entities} 实体 / +${r.instances} 实例`));
      } catch (e) {
        failed++;
        console.error(pc.red(`  ✗ ${p.domain ?? p.url_hash}: ${(e as Error).message}`));
      }
    }),
    args.concurrency,
  );

  const t = tokenSnapshot();
  const cost = estimatedCostUsd();
  console.log(pc.bold(`\n--- extract 结果 ---`));
  console.log(`成功 ${done} | 失败/跳过 ${failed} | 实体注册表 ${registry.entityCount()} 条`);
  console.log(pc.dim(`flash tokens in/out ${t.flashIn}/${t.flashOut} | 估算成本 $${cost.flash.toFixed(4)}`));
  db.close();
  return { done, failed };
}

export function parseExtractArgs(argv: string[]): ExtractArgs {
  const a: ExtractArgs = { db: settings.DB_PATH, limit: 500, concurrency: settings.LLM_CONCURRENCY };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--concurrency') a.concurrency = parseNonNegInt(argv[++i], '--concurrency');
  }
  if (a.limit < 1) throw new ArgError('--limit 必须大于 0');
  return a;
}

async function main(): Promise<void> {
  reexecWithProxychainsIfNeeded();
  await runExtract(parseExtractArgs(process.argv.slice(2)));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
