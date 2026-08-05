import Database from 'better-sqlite3';

const [sourcePath, targetPath] = process.argv.slice(2);
if (!sourcePath || !targetPath) throw new Error('source and target paths are required');

const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
const target = new Database(targetPath, { readonly: true, fileMustExist: true });
const query = `
  SELECT DISTINCT lower(trim(e.canonical)) AS natural_key, e.canonical
    FROM entities e
   WHERE EXISTS (
           SELECT 1 FROM entity_domains d
            WHERE d.entity_id=e.entity_id AND d.domain_id='underwater_acoustic'
         )
     AND EXISTS (
           SELECT 1 FROM github_repos r
            WHERE r.entity_id=e.entity_id AND r.status='ok' AND r.has_network_port=1
         )`;
const rows = (db) => db.prepare(query).all();
const sourceRows = rows(source);
const targetRows = rows(target);
const targetKeys = new Set(targetRows.map((row) => row.natural_key));
const missing = sourceRows.filter((row) => !targetKeys.has(row.natural_key));
const childCounts = Object.fromEntries(
  ['github_repos', 'protocol_summaries', 'entity_domain_summaries'].map((table) => [
    table,
    target.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
  ]),
);

console.log(JSON.stringify({
  source_total: sourceRows.length,
  target_total: targetRows.length,
  source_missing_from_target: missing.length,
  missing_sample: missing.slice(0, 10).map((row) => row.canonical),
  child_counts: childCounts,
  source_integrity: source.pragma('integrity_check', { simple: true }),
  target_integrity: target.pragma('integrity_check', { simple: true }),
}, null, 2));

source.close();
target.close();
