import type Database from 'better-sqlite3';
import { setSpendSink, type SpendEvent } from './usage.js';

type DB = InstanceType<typeof Database>;

/**
 * DeepSeek 预算账本：每次计费调用（flash/pro）逐条落库 `llm_spend`，
 * 花费跨进程/跨重启累计——同一 db 断点续跑时预算天然接着算。
 * 达预算由各调度循环（focus-crawl worker / watch loop / pipeline）
 * 在批间检查后优雅收尾；在飞请求不打断，可能有轻微超支。
 */
export class BudgetLedger {
  private insertStmt;
  private sumStmt;

  constructor(
    db: DB,
    /** 预算上限（USD）；<=0 表示不限。 */
    readonly budgetUsd: number,
  ) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS llm_spend (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ts TEXT NOT NULL DEFAULT (datetime('now')),
         bucket TEXT NOT NULL,
         tokens_in INTEGER NOT NULL,
         tokens_out INTEGER NOT NULL,
         cost_usd REAL NOT NULL
       )`,
    );
    this.insertStmt = db.prepare(
      'INSERT INTO llm_spend (bucket, tokens_in, tokens_out, cost_usd) VALUES (?, ?, ?, ?)',
    );
    this.sumStmt = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM llm_spend');
  }

  /** 挂到全局 usage 回调：之后每次 flash/pro 调用自动记账。 */
  install(): void {
    setSpendSink((e: SpendEvent) => {
      this.insertStmt.run(e.bucket, e.tokensIn, e.tokensOut, e.costUsd);
    });
  }

  uninstall(): void {
    setSpendSink(null);
  }

  /** 历史累计花费（USD，含之前所有轮次）。 */
  spentUsd(): number {
    return (this.sumStmt.get() as { total: number }).total;
  }

  remainingUsd(): number {
    return this.budgetUsd - this.spentUsd();
  }

  exceeded(): boolean {
    return this.budgetUsd > 0 && this.spentUsd() >= this.budgetUsd;
  }

  describe(): string {
    return this.budgetUsd > 0
      ? `已花 $${this.spentUsd().toFixed(4)} / 预算 $${this.budgetUsd.toFixed(2)}`
      : `已花 $${this.spentUsd().toFixed(4)}（不限预算）`;
  }
}
