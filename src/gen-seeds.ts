/* 通用种子生成：读检索词文件 → 项目自带 Serper 检索 → 内部去重 → 再与库内已抓 URL 去重 → 只保留全新来源。
 * 检索词文件：一行一个查询，空行与 # 开头的行忽略。
 * 用法：tsx src/gen-seeds.ts <queries.txt> <out.txt> [db-path]
 * 例：tsx src/gen-seeds.ts data/seeds/queries/underwater3.txt data/seeds/seed-underwater-acoustic-3.txt data/budget20.db */
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRetriever } from './retriever/factory.js';

const QUERIES_FILE = process.argv[2];
const OUT = process.argv[3];
const DB = process.argv[4] || 'data/budget20.db';

if (!QUERIES_FILE || !OUT) {
  console.error('用法: tsx src/gen-seeds.ts <queries.txt> <out.txt> [db-path]');
  process.exit(2);
}

function loadQueries(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

function keyOf(u: string): string {
  return u.replace(/[#?].*$/, '').replace(/\/+$/, '').toLowerCase();
}

function loadExisting(db: Database.Database): Set<string> {
  const seen = new Set<string>();
  const rows = db.prepare('SELECT url, normalized_url FROM pages').all() as Array<{
    url: string;
    normalized_url: string;
  }>;
  for (const r of rows) {
    if (r.url) seen.add(keyOf(r.url));
    if (r.normalized_url) seen.add(keyOf(r.normalized_url));
  }
  return seen;
}

async function main() {
  const queries = loadQueries(QUERIES_FILE);
  console.error(`[queries] ${queries.length} 条 <- ${QUERIES_FILE}`);

  const db = new Database(DB, { readonly: true });
  const existing = loadExisting(db);
  db.close();
  console.error(`[db] 已抓 URL keys: ${existing.size}`);

  const s = createRetriever();
  const seen = new Set<string>();
  const urls: string[] = [];
  let dropExisting = 0;
  for (const q of queries) {
    try {
      const hits = await s.search(q, { pages: 3 });
      let added = 0;
      for (const h of hits) {
        const u = (h.url || '').trim();
        if (!u || !/^https?:\/\//i.test(u)) continue;
        const key = keyOf(u);
        if (seen.has(key)) continue;
        seen.add(key);
        if (existing.has(key)) {
          dropExisting++;
          continue;
        }
        urls.push(u);
        added++;
      }
      console.error(`[q] ${q} -> +${added} (total new ${urls.length})`);
    } catch (e) {
      console.error(`[q-fail] ${q}: ${(e as Error).message}`);
    }
  }
  mkdirSync(dirname(OUT), { recursive: true });
  const header = `# 生成自 ${QUERIES_FILE}（已与库内去重）\n`;
  writeFileSync(OUT, header + urls.join('\n') + '\n');
  console.error(`\nWROTE ${urls.length} NEW seeds -> ${OUT} (skipped existing ${dropExisting})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
