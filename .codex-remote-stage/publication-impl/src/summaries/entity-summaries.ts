import { sleep } from '../worker-loop.js';
import { runGithubEnrich, type EnrichStats } from '../github/enrich.js';
import { runProtocolSummarize, type ProtoStats } from '../protocol/summary.js';
import { runDomainSummarize, selectTopDomainPairs, type DomainSumStats } from '../domain-summaries.js';
import { runAggregatorSummarize, type AggStats } from '../aggregator/summary.js';

import type { BudgetLedger } from '../llm/budget.js';
import type { SqliteDatabase as DB } from '../storage/database.js';

/* ============================================================
 * 实体摘要统一编排：把四条摘要生成器串成一次可预算增量闸门的回填 / 常驻消费。
 *  - software → runGithubEnrich（有 github→README；页面正文兜底；无 repo→联网搜索）
 *  - protocol → runProtocolSummarize（DeepSeek 联网搜索）
 *  - domain  → runDomainSummarize（每实体取置信度最高 1 领域，覆盖软件/协议/硬件）
 *  - aggregator → runAggregatorSummarize（聚合站，flash 从已抓正文提炼）
 * 预算增量闸门：记 start=ledger.spentUsd()，累计新增花费达 budgetDeltaUsd 或 ledger 总预算
 * 用尽即在批间优雅停止（在飞请求不打断，可能轻微超支）。
 *  - watch=false：一次性回填，每类一次全量 pass（limit=0），逐条闸门。
 *  - watch=true ：小批轮转消费新出现的缺摘要实体，直到 stop/预算用尽（供 pipeline 抓取时同步生成）。
 * ============================================================ */

export interface EntitySummaryOptions {
  /** 预算账本（须已 install()）；用于增量闸门与总预算判断。 */
  ledger: BudgetLedger;
  /** true=常驻小批轮转（pipeline 用）；false=一次性全量回填（默认）。 */
  watch?: boolean;
  /** watch 模式两轮之间的等待毫秒（无活可干时）。默认 5000。 */
  intervalMs?: number;
  /** 外部收尾信号：返回 true 时优雅停止。 */
  stop?: () => boolean;
  /** 本次运行允许的**新增**花费上限（USD）；<=0=不限（仅受 ledger 总预算约束）。 */
  budgetDeltaUsd?: number;
  /** watch 模式每轮每类处理条数上限；非 watch 时 0/缺省=单次全量回填，>0=单次只跑这么多条。默认 0。 */
  batch?: number;
  /** 四类合计并发数；为保持四类并行，最小为 4。默认 4。 */
  concurrency?: number;
  onProgress?: (s: EntitySummaryStats) => void;
}

export interface EntitySummaryStats {
  software: EnrichStats;
  protocol: ProtoStats;
  /** 领域感知摘要（每实体最高置信度 1 领域，覆盖软件/协议/硬件）。 */
  domain: DomainSumStats;
  aggregator: AggStats;
  /** 已执行的轮数（非 watch 恒为 1）。 */
  rounds: number;
}

export interface SummaryConcurrencyAllocation {
  software: number;
  protocol: number;
  domain: number;
  aggregator: number;
}

export function allocateSummaryConcurrency(requested: number): SummaryConcurrencyAllocation {
  const total = Math.max(4, Math.floor(Number.isFinite(requested) ? requested : 4));
  const base = Math.floor(total / 4);
  const extra = total % 4;
  return {
    software: base + (extra >= 1 ? 1 : 0),
    protocol: base + (extra >= 2 ? 1 : 0),
    domain: base + (extra >= 3 ? 1 : 0),
    aggregator: base,
  };
}

/** 可被 stop 打断的分段等待（避免 watch 收尾信号来了还要傻等一整个 interval）。 */
async function interruptibleSleep(ms: number, stop: () => boolean): Promise<void> {
  const step = 500;
  for (let waited = 0; waited < ms; waited += step) {
    if (stop()) return;
    await sleep(Math.min(step, ms - waited));
  }
}

export async function runEntitySummaries(db: DB, opts: EntitySummaryOptions): Promise<EntitySummaryStats> {
  const { ledger } = opts;
  const watch = opts.watch ?? false;
  const intervalMs = Math.max(1000, opts.intervalMs ?? 5000);
  const budgetDelta = opts.budgetDeltaUsd ?? 0;
  // batch=0/缺省 在非 watch 下表示单次全量（limit=0）；watch 下回落 20 条/轮。
  const batch = Math.max(0, opts.batch ?? 0);
  const concurrency = allocateSummaryConcurrency(opts.concurrency ?? 4);
  const start = ledger.spentUsd();
  const retryErrorsBefore = new Date().toISOString();

  // 逐条闸门：外部 stop / 总预算用尽 / 本次新增花费达上限，任一命中即优雅停。
  const shouldStop = (): boolean =>
    Boolean(opts.stop?.()) || ledger.exceeded() || (budgetDelta > 0 && ledger.spentUsd() - start >= budgetDelta);

  const total: EntitySummaryStats = {
    software: { processed: 0, ok: 0, noRepo: 0, noReadme: 0, errors: 0 },
    protocol: { processed: 0, ok: 0, errors: 0 },
    domain: { processed: 0, ok: 0, errors: 0 },
    aggregator: { processed: 0, ok: 0, errors: 0 },
    rounds: 0,
  };
  const emit = (): void => opts.onProgress?.(total);

  // 单轮：四类**并发**跑，各 limit 条（0=全量），共享总并发配额。
  // 并发而非串行：software 走 GitHub（无 token 时受 API 限流，几乎不花预算但极慢），若串行会饿死
  // 走 DeepSeek 联网搜索的 protocol/domain。各类写各自独立的表/total 分片，JS 单线程下互不踩踏。
  const onePass = async (limit: number): Promise<number> => {
    let did = 0;

    const runSoftware = async (): Promise<void> => {
      if (shouldStop()) return;
      const base = { ...total.software };
      const s = await runGithubEnrich(db, {
        limit,
        onlyMissing: true,
        concurrency: concurrency.software,
        shouldStop,
        retryErrorsBefore,
        onProgress: (cur) => {
          total.software = {
            processed: base.processed + cur.processed,
            ok: base.ok + cur.ok,
            noRepo: base.noRepo + cur.noRepo,
            noReadme: base.noReadme + cur.noReadme,
            errors: base.errors + cur.errors,
          };
          emit();
        },
      });
      total.software = {
        processed: base.processed + s.processed,
        ok: base.ok + s.ok,
        noRepo: base.noRepo + s.noRepo,
        noReadme: base.noReadme + s.noReadme,
        errors: base.errors + s.errors,
      };
      did += s.processed;
    };

    const runProtocol = async (): Promise<void> => {
      if (shouldStop()) return;
      const base = { ...total.protocol };
      const s = await runProtocolSummarize(db, {
        limit,
        onlyMissing: true,
        concurrency: concurrency.protocol,
        shouldStop,
        retryErrorsBefore,
        onProgress: (cur) => {
          total.protocol = { processed: base.processed + cur.processed, ok: base.ok + cur.ok, errors: base.errors + cur.errors };
          emit();
        },
      });
      total.protocol = { processed: base.processed + s.processed, ok: base.ok + s.ok, errors: base.errors + s.errors };
      did += s.processed;
    };

    const runDomain = async (): Promise<void> => {
      if (shouldStop()) return;
      const base = { ...total.domain };
      const s = await runDomainSummarize(db, {
        limit,
        onlyMissing: true,
        concurrency: concurrency.domain,
        shouldStop,
        retryErrorsBefore,
        selectRows: selectTopDomainPairs,
        onProgress: (cur) => {
          total.domain = { processed: base.processed + cur.processed, ok: base.ok + cur.ok, errors: base.errors + cur.errors };
          emit();
        },
      });
      total.domain = { processed: base.processed + s.processed, ok: base.ok + s.ok, errors: base.errors + s.errors };
      did += s.processed;
    };

    const runAggregator = async (): Promise<void> => {
      if (shouldStop()) return;
      const base = { ...total.aggregator };
      const s = await runAggregatorSummarize(db, {
        limit,
        onlyMissing: true,
        concurrency: concurrency.aggregator,
        shouldStop,
        onProgress: (cur) => {
          total.aggregator = { processed: base.processed + cur.processed, ok: base.ok + cur.ok, errors: base.errors + cur.errors };
          emit();
        },
      });
      total.aggregator = { processed: base.processed + s.processed, ok: base.ok + s.ok, errors: base.errors + s.errors };
      did += s.processed;
    };

    await Promise.all([runSoftware(), runProtocol(), runDomain(), runAggregator()]);
    emit();
    return did;
  };

  if (!watch) {
    // 一次性回填：单次 pass（batch=0 → limit=0 全量；batch>0 → 只跑这么多条，供串行流水线逐轮调用）。
    // 已处理（含失败）的实体会写行，单 pass 不会重复处理，故不会在失败项上打转烧预算；补失败项用 --all 重跑。
    total.rounds = 1;
    await onePass(batch);
    return total;
  }

  // watch：小批轮转，消费抓取新产出的缺摘要实体，直到 stop/预算增量用尽。
  const watchBatch = batch > 0 ? batch : 20;
  for (;;) {
    if (shouldStop()) break;
    const did = await onePass(watchBatch);
    total.rounds++;
    if (shouldStop()) break;
    if (did === 0) await interruptibleSleep(intervalMs, shouldStop);
  }
  return total;
}
