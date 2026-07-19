/* 临时：流水线排空后统一跑富集（GitHub/协议/聚合站摘要）+ 重建 FTS/vector 索引。 */
import Database from 'better-sqlite3';
import { runGithubEnrich } from './github/enrich.js';
import { runProtocolSummarize } from './protocol/summary.js';
import { runAggregatorSummarize } from './aggregator/summary.js';
import { collectDocs, rebuildFts, rebuildVec } from './search/store.js';

const DB = process.env.FINALIZE_DB || 'data/budget20.db';
const log = (s: string) => console.log('[finalize] ' + s);

async function main() {
  const db = new Database(DB);
  const gh = await runGithubEnrich(db, {
    limit: 5000,
    onlyMissing: true,
    allowSearch: true,
    concurrency: Number(process.env.GH_CONC) || 40,
  });
  log(`github 处理 ${gh.processed} · ok ${gh.ok} · 无仓库 ${gh.noRepo}`);
  const pr = await runProtocolSummarize(db, {
    limit: 5000,
    onlyMissing: true,
    concurrency: Number(process.env.PR_CONC) || 60,
  });
  log(`protocol 处理 ${pr.processed} · ok ${pr.ok}`);
  const agg = await runAggregatorSummarize(db, {
    limit: 5000,
    onlyMissing: true,
    concurrency: Number(process.env.AGG_CONC) || 60,
  });
  log(`aggregator 处理 ${agg.processed} · ok ${agg.ok}`);
  const docs = collectDocs(db);
  const fts = rebuildFts(db, docs);
  const vec = await rebuildVec(db, docs);
  log(`reindex FTS ${fts} · vec ${vec}`);
  db.close();
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
