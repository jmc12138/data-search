/**
 * 存量回填：给无领域的实体补领域标签（规则分类，confidence=0.7/source=rule），
 * 使领域关联摘要腿（entity-summaries 的 domain 腿）能覆盖它们。全部加法、幂等（可重复跑）。
 * 文本来源：实体自身字段 + github_repos 定稿摘要/关键词（提高命中率）。
 * 用法：tsx src/scripts/backfill-domains.ts --db /shared-data/budget20.db
 */
import Database from 'better-sqlite3';
import { classifyDomains } from '../core/domains.js';

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

const dbPath = arg('db', 'data/budget20.db')!;
const db = new Database(dbPath);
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

const rows = db
  .prepare(
    `SELECT e.entity_id, e.canonical, e.aliases, e.description, e.purpose, e.category, e.repo_url, e.homepage, e.vendor_or_org,
            g.summary_text, g.keywords_json
     FROM entities e LEFT JOIN github_repos g ON g.entity_id=e.entity_id AND g.status='ok'
     WHERE e.kind IN ('software','protocol','hardware')
       AND NOT EXISTS (SELECT 1 FROM entity_domains ed WHERE ed.entity_id=e.entity_id)`,
  )
  .all() as Array<Record<string, unknown>>;

let tagged = 0;
let covered = 0;
db.transaction(() => {
  for (const e of rows) {
    const text = [
      nz(e.canonical),
      jtext(e.aliases),
      nz(e.description),
      nz(e.purpose),
      nz(e.category),
      nz(e.repo_url),
      nz(e.homepage),
      nz(e.vendor_or_org),
      nz(e.summary_text),
      jtext(e.keywords_json),
    ].join(' ');
    const scored = classifyDomains(text);
    if (scored.length === 0) continue;
    covered++;
    for (const d of scored) {
      tagged += edPut.run({ entity_id: nz(e.entity_id), domain_id: d.domain_id, confidence: 0.7, source: 'rule', first_seen: now }).changes;
    }
  }
})();

console.log(`[backfill-domains] candidates=${rows.length} covered=${covered} entity_domains inserted=${tagged}`);
db.close();
