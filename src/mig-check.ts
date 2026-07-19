/**
 * 迁移自检（在副本上跑）：applySchema 后打印表/关键列/计数/词表行数，确认加法迁移安全、无数据丢失。
 * 用法：tsx src/mig-check.ts <db-path>
 */
import Database from 'better-sqlite3';
import { applySchema } from './storage/schema.js';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('usage: tsx src/mig-check.ts <db-path>');
  process.exit(1);
}

const db = new Database(dbPath);

function count(t: string): number | string {
  try {
    return (db.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number }).c;
  } catch {
    return 'ERR';
  }
}
function cols(t: string): string[] {
  try {
    return (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((r) => r.name);
  } catch {
    return [];
  }
}

const before: Record<string, number | string> = {};
for (const t of ['pages', 'page_extractions', 'entities', 'asset_instances', 'aggregators']) before[t] = count(t);

applySchema(db);

const after: Record<string, number | string> = {};
for (const t of ['pages', 'page_extractions', 'entities', 'asset_instances', 'aggregators']) after[t] = count(t);

console.log('== counts before -> after (must be unchanged) ==');
for (const t of Object.keys(before)) console.log(`  ${t}: ${before[t]} -> ${after[t]}`);

console.log('== new tables ==');
for (const t of ['domains', 'entity_domains', 'categories', 'crawl_batches']) console.log(`  ${t}: ${count(t)}`);

console.log('== new columns present? ==');
console.log('  entities.first_batch_id:', cols('entities').includes('first_batch_id'));
console.log('  page_extractions.primary_domain:', cols('page_extractions').includes('primary_domain'));
console.log('  page_extractions.domains_json:', cols('page_extractions').includes('domains_json'));
console.log('  asset_instances.domain_id:', cols('asset_instances').includes('domain_id'));
console.log('  asset_instances.batch_id:', cols('asset_instances').includes('batch_id'));
console.log('  aggregators.domain_id:', cols('aggregators').includes('domain_id'));
console.log('  aggregators.batch_id:', cols('aggregators').includes('batch_id'));

console.log('== domains seeded ==');
for (const r of db.prepare('SELECT domain_id, name_zh, parent_id FROM domains ORDER BY parent_id IS NOT NULL, domain_id').all() as Array<Record<string, unknown>>) {
  console.log(`  ${r.domain_id} | ${r.name_zh} | parent=${r.parent_id ?? '-'}`);
}
console.log('== categories seeded ==', count('categories'));
db.close();
