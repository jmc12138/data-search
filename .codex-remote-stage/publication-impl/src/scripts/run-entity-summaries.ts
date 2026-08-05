import { closeDatabase, openWritableDatabase } from '../storage/database.js';
import { initProxy } from '../llm.js';
import { BudgetLedger } from '../llm/budget.js';
import { loadTopicProfile, setActiveTopicProfile } from '../core/topic-profile.js';
import { runEntitySummaries } from '../summaries/entity-summaries.js';
import { githubStats } from '../github/enrich.js';
import { protocolStats } from '../protocol/summary.js';
import { domainSummaryStats } from '../domain-summaries.js';
import { aggregatorSummaryStats } from '../aggregator/summary.js';

/**
 * 实体摘要全库回填：给缺摘要的软件/协议实体、缺领域关联摘要的实体、缺摘要的聚合站各生成一条大模型摘要。
 *   software → GitHub README（页面正文兜底；无 repo→DeepSeek 联网搜索）
 *   protocol → DeepSeek 联网搜索
 *   domain  → 每实体取置信度最高 1 领域（覆盖软件/协议/硬件），DeepSeek 联网搜索
 *   aggregator → flash 从已抓页面正文提炼
 * 用法：tsx src/scripts/run-entity-summaries.ts --db data/budget20.db --topic topics/underwater.json [--budget 60] [--conc 4] [--batch 0]
 *   --db      SQLite 路径。默认 data/budget20.db。
 *   --topic   主题 profile JSON；提示词按此主题中性化（缺省回落通用「信号/数据发现」表述）。
 *   --budget  本次**新增**花费上限(USD)，与流水线共用 llm_spend 账本累计；达上限批间优雅停。0=不限。默认 60。
 *   --conc    各类合计并发数。默认 4。
 *   --batch   0=单次全量回填（默认）；>0 仅跑这么多条（调试用）。
 */
function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

async function main(): Promise<void> {
  const dbPath = arg('db', 'data/budget20.db')!;
  const topic = arg('topic');
  const budgetDeltaUsd = Number(arg('budget', '60'));
  const conc = Math.max(1, Number(arg('conc', '4')));
  const batch = Math.max(0, Number(arg('batch', '0')));

  if (topic) setActiveTopicProfile(loadTopicProfile(topic));

  initProxy();
  const db = openWritableDatabase(dbPath);
  db.pragma('busy_timeout = 30000');
  // budgetUsd=0（不设总上限）：只靠 budgetDeltaUsd 限制本次新增花费。
  const ledger = new BudgetLedger(db, 0);
  ledger.install();

  const start = ledger.spentUsd();
  console.log(
    `[ent-sum] start db=${dbPath} topic=${topic ?? '(default)'} 新增预算=$${budgetDeltaUsd || '不限'} conc=${conc} batch=${batch || '全量'}`,
  );
  console.log(`[ent-sum] 起始累计花费 ${ledger.describe()}`);

  const stats = await runEntitySummaries(db, {
    ledger,
    watch: false,
    budgetDeltaUsd,
    batch,
    concurrency: conc,
    onProgress: (s) => {
      const done = s.software.processed + s.protocol.processed + s.domain.processed + s.aggregator.processed;
      if (done % 20 === 0 || done <= 5) {
        console.log(
          `[ent-sum] sw ok=${s.software.ok}/${s.software.processed}(noRepo=${s.software.noRepo}) ` +
            `| proto ok=${s.protocol.ok}/${s.protocol.processed} ` +
            `| dom ok=${s.domain.ok}/${s.domain.processed} ` +
            `| agg ok=${s.aggregator.ok}/${s.aggregator.processed} ` +
            `| 本次新增 $${(ledger.spentUsd() - start).toFixed(4)} | ${ledger.describe()}`,
        );
      }
    },
  });

  const gh = githubStats(db);
  const pr = protocolStats(db);
  const ds = domainSummaryStats(db);
  const ag = aggregatorSummaryStats(db);
  console.log(`[ent-sum] done`, JSON.stringify(stats));
  console.log(
    `[ent-sum] 表内 ok：software=${gh.ok}/${gh.total} | protocol=${pr.ok}/${pr.total} | entity_domain=${ds.ok}/${ds.total} | aggregator=${ag.ok}/${ag.total}`,
  );
  console.log(`[ent-sum] 本次新增花费 $${(ledger.spentUsd() - start).toFixed(4)} | ${ledger.describe()}`);
  if (budgetDeltaUsd > 0 && ledger.spentUsd() - start >= budgetDeltaUsd) {
    console.log(`[ent-sum] 注意：已达本次新增预算上限，可能仍有未处理实体；提高 --budget 后重跑即可续跑（只补缺）。`);
  }
  ledger.uninstall();
  closeDatabase(db);
}

void main();
