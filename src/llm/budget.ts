import Database from 'better-sqlite3';
import { setSerperSink, setSpendSink, type SpendEvent } from './usage.js';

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
    ensureSpendTable(db);
    this.insertStmt = db.prepare(
      'INSERT INTO llm_spend (bucket, kind, tokens_in, tokens_out, cost_usd) VALUES (?, ?, ?, ?, ?)',
    );
    this.sumStmt = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM llm_spend');
  }

  /** 挂到全局 usage 回调：之后每次 flash/pro 调用自动记账，每次 Serper 请求记一行(bucket='serper',cost=0)。 */
  install(): void {
    setSpendSink((e: SpendEvent) => {
      this.insertStmt.run(e.bucket, 'llm', e.tokensIn, e.tokensOut, e.costUsd);
    });
    setSerperSink(() => {
      this.insertStmt.run('serper', 'serper', 1, 0, 0); // tokens_in 借用作调用次数，SUM 即总次数
    });
  }

  uninstall(): void {
    setSpendSink(null);
    setSerperSink(null);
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

/**
 * agentic expand（Claude Agent SDK，SDK 直接返回整次总花费）一次性落账到 llm_spend
 * （bucket='agent'），看板费用统计与预算累计都能看到。落账失败只告警不阻断主流程。
 */
export function recordAgentSpend(dbPath: string, costUsd: number): void {
  if (!(costUsd > 0)) return;
  try {
    const db = new Database(dbPath);
    try {
      db.pragma('busy_timeout = 5000');
      ensureSpendTable(db);
      db.prepare("INSERT INTO llm_spend (bucket, kind, tokens_in, tokens_out, cost_usd) VALUES ('agent', 'agent', 0, 0, ?)").run(
        costUsd,
      );
    } finally {
      db.close();
    }
  } catch (e) {
    console.error(`[budget] agent 花费落账失败: ${(e as Error).message}`);
  }
}

/**
 * 建 llm_spend 表并确保有 kind 列（区分 llm 计费 / serper 计数 / agent 花费）。
 * 旧库补列后按 bucket 回填 kind。幂等。
 */
export function ensureSpendTable(db: DB): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS llm_spend (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       ts TEXT NOT NULL DEFAULT (datetime('now')),
       bucket TEXT NOT NULL,
       kind TEXT,
       tokens_in INTEGER NOT NULL,
       tokens_out INTEGER NOT NULL,
       cost_usd REAL NOT NULL
     )`,
  );
  const cols = db.pragma('table_info(llm_spend)') as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'kind')) {
    db.exec('ALTER TABLE llm_spend ADD COLUMN kind TEXT');
  }
  db.exec(
    `UPDATE llm_spend SET kind =
       CASE bucket WHEN 'serper' THEN 'serper' WHEN 'agent' THEN 'agent' ELSE 'llm' END
     WHERE kind IS NULL`,
  );
}
