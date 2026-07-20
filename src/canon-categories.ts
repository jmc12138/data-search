/**
 * 一次性/可复跑：把库中已有实体的 category 归一到标准分类（见 domains.ts / canonicalizeCategory）。
 * 幂等：只在归一结果与现值不同时 UPDATE。github_repos.category（软件展示优先字段）一并归一。
 *
 * 用法：tsx src/canon-categories.ts --db data/budget20.db [--dry]
 */
import Database from 'better-sqlite3';
import { canonicalizeCategory } from './domains.js';

type Kind = 'software' | 'protocol' | 'hardware';

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

function tableExists(db: InstanceType<typeof Database>, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function main(): void {
  const dbPath = arg('db', 'data/budget20.db')!;
  const dry = process.argv.includes('--dry');
  const db = new Database(dbPath);

  const before = db
    .prepare("SELECT kind, COUNT(DISTINCT COALESCE(NULLIF(TRIM(category),''),'其他')) c FROM entities GROUP BY kind")
    .all() as Array<{ kind: string; c: number }>;

  let changed = 0;
  const upd = db.prepare('UPDATE entities SET category=@cat WHERE entity_id=@id');
  const tx = db.transaction((rows: Array<{ entity_id: string; kind: Kind; category: string | null }>) => {
    for (const r of rows) {
      const canon = canonicalizeCategory(r.kind, r.category);
      if (canon !== (r.category ?? '')) {
        if (!dry) upd.run({ cat: canon, id: r.entity_id });
        changed++;
      }
    }
  });
  const rows = db
    .prepare("SELECT entity_id, kind, category FROM entities WHERE kind IN ('software','protocol','hardware')")
    .all() as Array<{ entity_id: string; kind: Kind; category: string | null }>;
  tx(rows);

  let ghChanged = 0;
  if (tableExists(db, 'github_repos')) {
    const gUpd = db.prepare('UPDATE github_repos SET category=@cat WHERE rowid=@rid');
    const gRows = db
      .prepare("SELECT rowid rid, category FROM github_repos WHERE category IS NOT NULL AND TRIM(category)<>''")
      .all() as Array<{ rid: number; category: string }>;
    const gtx = db.transaction((rs: typeof gRows) => {
      for (const r of rs) {
        const canon = canonicalizeCategory('software', r.category);
        if (canon !== r.category) {
          if (!dry) gUpd.run({ cat: canon, rid: r.rid });
          ghChanged++;
        }
      }
    });
    gtx(gRows);
  }

  const after = db
    .prepare("SELECT kind, COUNT(DISTINCT COALESCE(NULLIF(TRIM(category),''),'其他')) c FROM entities GROUP BY kind")
    .all() as Array<{ kind: string; c: number }>;

  console.log(`[canon-categories] ${dry ? '(dry-run) ' : ''}db=${dbPath}`);
  console.log('  distinct categories 前:', JSON.stringify(before));
  console.log('  distinct categories 后:', JSON.stringify(after));
  console.log(`  entities 归一 ${changed} · github_repos 归一 ${ghChanged}`);
  db.close();
}

main();
