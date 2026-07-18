import Database from 'better-sqlite3';
import { runGithubEnrich } from '../github/enrich.js';
import { runProtocolSummarize } from '../protocol/summary.js';

async function main(): Promise<void> {
  const db = new Database('data/budget20.db');
  const swLimit = Number(process.env.SW_LIMIT) || 1300;
  const prLimit = Number(process.env.PR_LIMIT) || 800;
  const ghConc = Number(process.env.GH_CONC) || 40;
  const prConc = Number(process.env.PR_CONC) || 60;

  console.log(`[batch] github enrich start limit=${swLimit} conc=${ghConc}`);
  const gh = await runGithubEnrich(db, {
    limit: swLimit,
    onlyMissing: true,
    allowSearch: true,
    concurrency: ghConc,
    onProgress: (s) => {
      if (s.processed % 10 === 0)
        console.log(`[gh] processed=${s.processed} ok=${s.ok} noRepo=${s.noRepo} noReadme=${s.noReadme} err=${s.errors}`);
    },
  });
  console.log(`[batch] github done`, gh);

  console.log(`[batch] protocol summarize start limit=${prLimit} conc=${prConc}`);
  const pr = await runProtocolSummarize(db, {
    limit: prLimit,
    onlyMissing: true,
    concurrency: prConc,
    onProgress: (s) => {
      if (s.processed % 10 === 0) console.log(`[pr] processed=${s.processed} ok=${s.ok} err=${s.errors}`);
    },
  });
  console.log(`[batch] protocol done`, pr);
  db.close();
}

void main();
