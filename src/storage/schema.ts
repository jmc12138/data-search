import type Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOMAINS, CATEGORIES } from '../domains.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 应用 schema.sql（建表 + PRAGMA）。schema.sql 是表结构的**唯一来源**：
 * SqliteStore.init() 与 classify.ts 都走这里，避免 DDL 散落两处导致漂移。
 */
export function applySchema(db: InstanceType<typeof Database>): void {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('cache_size = -65536');      // 64MB page cache（pages.text 大列，默认 ~2MB 太小）
  db.pragma('mmap_size = 268435456');    // 256MB mmap，读大正文列减少系统调用
  db.pragma('wal_autocheckpoint = 4000');
  migrateLegacyLabels(db);
  migrateAddColumns(db);
  const schema = readFileSync(join(HERE, 'schema.sql'), 'utf8');
  db.exec(schema);
  backfillDerivedColumns(db);
  seedDomainTaxonomy(db);
}

/** 幂等预置领域/分类词表（INSERT OR IGNORE：已存在不覆盖，便于人工微调后保留）。 */
function seedDomainTaxonomy(db: InstanceType<typeof Database>): void {
  if (tableColumns(db, 'domains').size === 0) return;
  const now = new Date().toISOString();
  const insDomain = db.prepare(
    `INSERT OR IGNORE INTO domains (domain_id, name_zh, name_en, parent_id, description, keywords_json, created_at)
     VALUES (@domain_id, @name_zh, @name_en, @parent_id, @description, @keywords_json, @created_at)`,
  );
  const insCat = db.prepare(
    `INSERT OR IGNORE INTO categories (kind, domain_id, category_slug, name_zh)
     VALUES (@kind, @domain_id, @category_slug, @name_zh)`,
  );
  db.transaction(() => {
    for (const d of DOMAINS) {
      insDomain.run({
        domain_id: d.domain_id,
        name_zh: d.name_zh,
        name_en: d.name_en,
        parent_id: d.parent_id,
        description: d.description,
        keywords_json: JSON.stringify(d.keywords),
        created_at: now,
      });
    }
    for (const c of CATEGORIES) {
      insCat.run({ kind: c.kind, domain_id: c.domain_id, category_slug: c.category_slug, name_zh: c.name_zh });
    }
  })();
}

/** 已有库补新列（新库由 schema.sql 直接建全）。 */
function migrateAddColumns(db: InstanceType<typeof Database>): void {
  const addIfMissing = (table: string, column: string, ddl: string): void => {
    const columns = tableColumns(db, table);
    if (columns.size === 0 || columns.has(column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  addIfMissing('pages', 'text_len', 'text_len INTEGER NOT NULL DEFAULT 0');
  addIfMissing('entities', 'canonical_norm', 'canonical_norm TEXT');
  addIfMissing('entities', 'norm_len', 'norm_len INTEGER');
  // 导航四项改造：entities 元数据列
  addIfMissing('entities', 'category', 'category TEXT');
  addIfMissing('entities', 'repo_url', 'repo_url TEXT');
  addIfMissing('entities', 'license', 'license TEXT');
  addIfMissing('entities', 'lang', 'lang TEXT');
  // asset_instances：可达端点/指纹/归属软件列
  addIfMissing('asset_instances', 'software', 'software TEXT');
  addIfMissing('asset_instances', 'port', 'port INTEGER');
  addIfMissing('asset_instances', 'ip', 'ip TEXT');
  addIfMissing('asset_instances', 'version', 'version TEXT');
  addIfMissing('asset_instances', 'operator', 'operator TEXT');
  addIfMissing('asset_instances', 'lat', 'lat REAL');
  addIfMissing('asset_instances', 'lon', 'lon REAL');
  addIfMissing('asset_instances', 'access', 'access TEXT');
  addIfMissing('asset_instances', 'fp_title', 'fp_title TEXT');
  addIfMissing('asset_instances', 'fp_favicon', 'fp_favicon TEXT');
  addIfMissing('asset_instances', 'fp_server', 'fp_server TEXT');
  addIfMissing('asset_instances', 'fp_path', 'fp_path TEXT');
  // page_extractions：新四项 JSON + 页面分类/相关度
  addIfMissing('page_extractions', 'page_class', 'page_class TEXT');
  addIfMissing('page_extractions', 'relevance', 'relevance REAL');
  addIfMissing('page_extractions', 'software_json', 'software_json TEXT');
  addIfMissing('page_extractions', 'protocols_json', 'protocols_json TEXT');
  addIfMissing('page_extractions', 'aggregator_json', 'aggregator_json TEXT');
  // 领域维度：已有库补列
  addIfMissing('entities', 'first_batch_id', 'first_batch_id TEXT');
  addIfMissing('page_extractions', 'primary_domain', 'primary_domain TEXT');
  addIfMissing('page_extractions', 'domains_json', 'domains_json TEXT');
  addIfMissing('asset_instances', 'domain_id', 'domain_id TEXT');
  addIfMissing('asset_instances', 'batch_id', 'batch_id TEXT');
  addIfMissing('aggregators', 'domain_id', 'domain_id TEXT');
  addIfMissing('aggregators', 'batch_id', 'batch_id TEXT');
  // 旧 dispatch 索引被 (status, priority DESC, depth ASC) 取代
  db.exec('DROP INDEX IF EXISTS idx_frontier_dispatch');
}

/** 回填派生列（幂等：只更新尚未回填的行）。 */
function backfillDerivedColumns(db: InstanceType<typeof Database>): void {
  db.exec(
    `UPDATE pages SET text_len = length(trim(text))
     WHERE text_len = 0 AND text IS NOT NULL AND text <> ''`,
  );
}

function tableColumns(db: InstanceType<typeof Database>, table: string): Set<string> {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function migrateTable(
  db: InstanceType<typeof Database>,
  table: 'page_labels' | 'domain_labels',
  requiredColumn: string,
): void {
  const columns = tableColumns(db, table);
  if (columns.size === 0 || columns.has(requiredColumn)) return;
  const backup = `${table}_legacy_5facet_${Date.now()}`;
  db.exec(`ALTER TABLE ${table} RENAME TO ${backup}`);
}

function migrateLegacyLabels(db: InstanceType<typeof Database>): void {
  migrateTable(db, 'page_labels', 'is_asset');
  migrateTable(db, 'domain_labels', 'is_asset');
}
