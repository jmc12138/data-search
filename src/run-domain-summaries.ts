import Database from 'better-sqlite3';
import { applySchema } from './storage/schema.js';
import { initProxy } from './llm.js';
import { BudgetLedger } from './llm/budget.js';
import { runDomainSummarize, domainSummaryStats } from './domain-summaries.js';

/**
 * 全库领域感知摘要跑批：给每个 (实体×领域) 生成「该实体在该领域的应用」摘要。
 * 用法：tsx src/run-domain-summaries.ts --db data/budget20.db [--budget 40] [--limit 0] [--conc 8] [--all]
 *   --budget  DeepSeek 预算上限(USD)，达上限批间优雅停止；0=不限。默认 40。
 *   --limit   本次最多处理的 (实体×领域) 对数；0=全部。默认 0。
 *   --conc    并发数。默认 8。
 *   --all     重跑已有摘要（默认只补缺 onlyMissing）。
 */
function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

async function main(): Promise<void> {
  const dbPath = arg('db', 'data/budget20.db')!;
  const budget = Number(arg('budget', '40'));
  const limit = Number(arg('limit', '0'));
  const conc = Math.max(1, Number(arg('conc', '8')));
  const onlyMissing = !process.argv.includes('--all');

  initProxy();
  const db = new Database(dbPath);
  db.pragma('busy_timeout = 30000');
  applySchema(db);
  const ledger = new BudgetLedger(db, budget);
  ledger.install();

  console.log(
    `[dom-sum] start db=${dbPath} budget=$${budget} limit=${limit || '全部'} conc=${conc} onlyMissing=${onlyMissing}`,
  );
  console.log(`[dom-sum] 起始花费 ${ledger.describe()}`);

  const stats = await runDomainSummarize(db, {
    limit,
    onlyMissing,
    concurrency: conc,
    shouldStop: () => ledger.exceeded(),
    onProgress: (s, row) => {
      if (s.processed % 10 === 0 || s.processed <= 5) {
        console.log(
          `[dom-sum] processed=${s.processed} ok=${s.ok} err=${s.errors} | 最近 ${row.canonical}@${row.domain_id} | ${ledger.describe()}`,
        );
      }
    },
  });

  const st = domainSummaryStats(db);
  console.log(`[dom-sum] done`, stats, `| 表内 ok=${st.ok}/${st.total} | ${ledger.describe()}`);
  if (ledger.exceeded()) console.log(`[dom-sum] 注意：已达预算上限，可能有未处理的对；提高 --budget 后重跑(默认只补缺)即可续跑。`);
  ledger.uninstall();
  db.close();
}

void main();
