/**
 * 存量回填：给已有实体/页面/资产/聚合站补领域（domain）。全部加法、幂等（可重复跑）。
 *   - entities        → entity_domains（规则分类：canonical/别名/描述/类别/仓库/主页/vendor）
 *   - page_extractions→ primary_domain + domains_json（summary/topic/keywords/软件/协议 JSON）
 *   - asset_instances → domain_id（优先取所属软件实体的主域，回退本页主域）
 *   - aggregators     → domain_id（优先本页主域，回退 域名/lists_software 规则分类）
 * 用法：tsx src/backfill-domains.ts <db-path>
 */
import Database from 'better-sqlite3';
import { applySchema } from './storage/schema.js';
import { classifyDomains, primaryDomain } from './domains.js';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('usage: tsx src/backfill-domains.ts <db-path>');
  process.exit(1);
}
const db = new Database(dbPath);
applySchema(db); // 确保表/列就位（幂等）
db.pragma('busy_timeout = 30000');

const now = new Date().toISOString();
const nz = (v: unknown): string => (v == null ? '' : String(v));
function jtext(v: unknown): string {
  try {
    const a = JSON.parse(nz(v) || '[]');
    return Array.isArray(a) ? a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') : nz(v);
  } catch {
    return nz(v);
  }
}

const edPut = db.prepare(
  `INSERT OR IGNORE INTO entity_domains (entity_id, domain_id, confidence, source, first_seen)
   VALUES (@entity_id, @domain_id, @confidence, @source, @first_seen)`,
);

// ---- 1) entities → entity_domains ----
let entTagged = 0;
const ents = db
  .prepare('SELECT entity_id, canonical, aliases, description, category, repo_url, homepage, vendor_or_org FROM entities')
  .all() as Array<Record<string, unknown>>;
const entDomainPrimary = new Map<string, string>();
db.transaction(() => {
  for (const e of ents) {
    const id = nz(e.entity_id);
    const text = [
      nz(e.canonical),
      jtext(e.aliases),
      nz(e.description),
      nz(e.category),
      nz(e.repo_url),
      nz(e.homepage),
      nz(e.vendor_or_org),
    ].join(' ');
    const scored = classifyDomains(text);
    if (scored.length === 0) continue;
    entDomainPrimary.set(id, scored[0].domain_id);
    for (const d of scored) {
      const info = edPut.run({ entity_id: id, domain_id: d.domain_id, confidence: 0.7, source: 'rule', first_seen: now });
      if (info.changes > 0) entTagged++;
    }
  }
})();

// ---- 2) page_extractions → primary_domain / domains_json ----
let pagesTagged = 0;
const pePut = db.prepare('UPDATE page_extractions SET primary_domain=@pd, domains_json=@dj WHERE url_hash=@h');
const peRows = db
  .prepare(
    `SELECT url_hash, summary, primary_topic, keywords_json, software_json, protocols_json
     FROM page_extractions WHERE primary_domain IS NULL`,
  )
  .all() as Array<Record<string, unknown>>;
db.transaction(() => {
  for (const p of peRows) {
    const text = [
      nz(p.summary),
      nz(p.primary_topic),
      jtext(p.keywords_json),
      jtext(p.software_json),
      jtext(p.protocols_json),
    ].join(' ');
    const scored = classifyDomains(text);
    const pd = primaryDomain(text);
    if (!pd && scored.length === 0) continue;
    pePut.run({ h: nz(p.url_hash), pd, dj: JSON.stringify(scored.map((d) => d.domain_id)) });
    pagesTagged++;
  }
})();

// 页面主域索引（url_hash → primary_domain），供资产/聚合站回退。
const pagePrimary = new Map<string, string>();
for (const r of db.prepare("SELECT url_hash, primary_domain FROM page_extractions WHERE primary_domain IS NOT NULL").all() as Array<
  Record<string, unknown>
>) {
  pagePrimary.set(nz(r.url_hash), nz(r.primary_domain));
}

// ---- 3) asset_instances → domain_id（软件实体主域 → 本页主域） ----
let assetsTagged = 0;
const asPut = db.prepare('UPDATE asset_instances SET domain_id=@d WHERE instance_id=@id');
const asRows = db
  .prepare('SELECT instance_id, entity_id, software FROM asset_instances WHERE domain_id IS NULL')
  .all() as Array<Record<string, unknown>>;
db.transaction(() => {
  for (const a of asRows) {
    let dom = entDomainPrimary.get(nz(a.entity_id)) ?? '';
    if (!dom && nz(a.software)) {
      const row = db
        .prepare(
          `SELECT ed.domain_id d FROM entity_domains ed JOIN entities e ON e.entity_id=ed.entity_id
           WHERE e.canonical=? ORDER BY ed.confidence DESC LIMIT 1`,
        )
        .get(nz(a.software)) as { d?: string } | undefined;
      dom = row?.d ?? '';
    }
    if (!dom) continue;
    asPut.run({ id: nz(a.instance_id), d: dom });
    assetsTagged++;
  }
})();

// ---- 4) aggregators → domain_id（本页主域 → 域名/lists_software 规则分类） ----
let aggTagged = 0;
const agPut = db.prepare('UPDATE aggregators SET domain_id=@d WHERE url_hash=@h');
const agRows = db
  .prepare('SELECT url_hash, domain, lists_software FROM aggregators WHERE domain_id IS NULL')
  .all() as Array<Record<string, unknown>>;
db.transaction(() => {
  for (const a of agRows) {
    let dom = pagePrimary.get(nz(a.url_hash)) ?? '';
    if (!dom) dom = primaryDomain([nz(a.domain), jtext(a.lists_software)].join(' ')) ?? '';
    if (!dom) continue;
    agPut.run({ h: nz(a.url_hash), d: dom });
    aggTagged++;
  }
})();

console.log('== backfill done ==');
console.log('  entity_domains inserted:', entTagged, '（覆盖实体', entDomainPrimary.size, '/', ents.length, '）');
console.log('  page_extractions tagged:', pagesTagged);
console.log('  asset_instances tagged :', assetsTagged);
console.log('  aggregators tagged     :', aggTagged);
console.log('== entity_domains by domain ==');
for (const r of db
  .prepare('SELECT domain_id, COUNT(*) c FROM entity_domains GROUP BY domain_id ORDER BY c DESC')
  .all() as Array<Record<string, unknown>>) {
  console.log(`  ${r.domain_id}: ${r.c}`);
}
db.close();
