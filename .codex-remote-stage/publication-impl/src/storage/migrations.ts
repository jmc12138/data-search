import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rebuildBackfillEdges } from './edges.js';
import type { Migration } from './migration-runner.js';

import type { SqliteDatabase as DB } from './migration-runner.js';
const HERE = dirname(fileURLToPath(import.meta.url));

export const DATABASE_MIGRATIONS: readonly Migration<DB>[] = [
  { version: 1, name: 'baseline-schema', up: applyBaselineSchema },
  { version: 2, name: 'repair-legacy-labels', up: repairLegacyLabels },
  { version: 3, name: 'add-lifecycle-columns', up: addLifecycleColumns },
  { version: 4, name: 'reconcile-derived-data', up: reconcileDerivedData },
  { version: 5, name: 'add-crawl-run-task-name', up: addCrawlRunTaskName },
  { version: 6, name: 'add-keyword-reviewed', up: addKeywordReviewed },
  { version: 7, name: 'extend-pipeline-runs', up: extendPipelineRuns },
  { version: 8, name: 'add-crawl-retry-lifecycle', up: addCrawlRetryLifecycle },
  { version: 9, name: 'add-keyword-decision-lifecycle', up: addKeywordDecisionLifecycle },
  { version: 10, name: 'enforce-single-pipeline-run', up: enforceSinglePipelineRun },
  { version: 11, name: 'repair-pipeline-run-finished-at', up: repairPipelineRunFinishedAt },
  { version: 12, name: 'add-publication-ledger', up: addPublicationLedger },
  { version: 13, name: 'add-publication-outbox-triggers', up: addPublicationOutboxTriggers },
  { version: 14, name: 'add-publication-source-observation', up: addPublicationSourceObservation },
];

function applyBaselineSchema(db: DB): void {
  addLifecycleColumns(db);
  const schema = readFileSync(join(HERE, 'schema.sql'), 'utf8')
    .replace(/^\s*PRAGMA\s+[^;]+;\s*$/gim, '');
  db.exec(schema);
}

function repairLegacyLabels(db: DB): void {
  renameIfMissingColumn(db, 'page_labels', 'is_asset');
  renameIfMissingColumn(db, 'domain_labels', 'is_asset');
}

function addLifecycleColumns(db: DB): void {
  const addIfMissing = (table: string, column: string, ddl: string): void => {
    const columns = tableColumns(db, table);
    if (columns.size === 0 || columns.has(column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };

  addIfMissing('pages', 'text_len', 'text_len INTEGER NOT NULL DEFAULT 0');
  addIfMissing('entities', 'canonical_norm', 'canonical_norm TEXT');
  addIfMissing('entities', 'norm_len', 'norm_len INTEGER');
  addIfMissing('entities', 'category', 'category TEXT');
  addIfMissing('entities', 'repo_url', 'repo_url TEXT');
  addIfMissing('entities', 'license', 'license TEXT');
  addIfMissing('entities', 'lang', 'lang TEXT');
  addIfMissing('entities', 'purpose', 'purpose TEXT');
  addIfMissing('entities', 'first_batch_id', 'first_batch_id TEXT');

  for (const [column, ddl] of [
    ['software', 'software TEXT'], ['port', 'port INTEGER'], ['ip', 'ip TEXT'], ['version', 'version TEXT'],
    ['operator', 'operator TEXT'], ['lat', 'lat REAL'], ['lon', 'lon REAL'], ['access', 'access TEXT'],
    ['fp_title', 'fp_title TEXT'], ['fp_favicon', 'fp_favicon TEXT'], ['fp_server', 'fp_server TEXT'], ['fp_path', 'fp_path TEXT'],
    ['domain_id', 'domain_id TEXT'], ['batch_id', 'batch_id TEXT'],
  ] as const) addIfMissing('asset_instances', column, ddl);

  for (const [column, ddl] of [
    ['page_class', 'page_class TEXT'], ['relevance', 'relevance REAL'], ['software_json', 'software_json TEXT'],
    ['protocols_json', 'protocols_json TEXT'], ['aggregator_json', 'aggregator_json TEXT'], ['primary_domain', 'primary_domain TEXT'],
    ['domains_json', 'domains_json TEXT'],
  ] as const) addIfMissing('page_extractions', column, ddl);

  for (const [table, column, ddl] of [
    ['aggregators', 'domain_id', 'domain_id TEXT'], ['aggregators', 'batch_id', 'batch_id TEXT'],
    ['search_keywords', 'pages_fetched', 'pages_fetched INTEGER NOT NULL DEFAULT 0'],
  ] as const) addIfMissing(table, column, ddl);

  if (tableColumns(db, 'llm_spend').size > 0) {
    addIfMissing('llm_spend', 'kind', 'kind TEXT');
    db.exec(
      `UPDATE llm_spend SET kind =
         CASE bucket WHEN 'serper' THEN 'serper' WHEN 'agent' THEN 'agent' ELSE 'llm' END
       WHERE kind IS NULL`,
    );
  }
  for (const [column, ddl] of [
    ['source', 'source TEXT'], ['category', 'category TEXT'], ['deployment_json', 'deployment_json TEXT'],
    ['tech_stack_json', 'tech_stack_json TEXT'], ['hardware_json', 'hardware_json TEXT'], ['license', 'license TEXT'],
    ['homepage', 'homepage TEXT'], ['vendor', 'vendor TEXT'], ['stars', 'stars INTEGER'],
    ['last_active', 'last_active TEXT'], ['keywords_json', 'keywords_json TEXT'], ['confidence', 'confidence REAL'],
  ] as const) addIfMissing('github_repos', column, ddl);
  db.exec('DROP INDEX IF EXISTS idx_frontier_dispatch');
}

function reconcileDerivedData(db: DB): void {
  db.exec(
    `UPDATE pages SET text_len = length(trim(text))
     WHERE text_len = 0 AND text IS NOT NULL AND text <> ''`,
  );
  tryExec(
    db,
    `UPDATE entities SET purpose = (
       SELECT ps.purpose FROM protocol_summaries ps
       WHERE ps.entity_id = entities.entity_id AND ps.purpose IS NOT NULL AND ps.purpose <> '')
     WHERE kind='protocol' AND (purpose IS NULL OR purpose='')
       AND EXISTS (SELECT 1 FROM protocol_summaries ps
         WHERE ps.entity_id = entities.entity_id AND ps.purpose IS NOT NULL AND ps.purpose <> '')`,
  );
  tryExec(
    db,
    `UPDATE entities SET purpose = (
       SELECT gr.purpose FROM github_repos gr
       WHERE gr.entity_id = entities.entity_id AND gr.purpose IS NOT NULL AND gr.purpose <> '')
     WHERE kind='software' AND (purpose IS NULL OR purpose='')
       AND EXISTS (SELECT 1 FROM github_repos gr
         WHERE gr.entity_id = entities.entity_id AND gr.purpose IS NOT NULL AND gr.purpose <> '')`,
  );
  rebuildBackfillEdges(db);
}

// 运行历史新增「任务名」列（初始关键词摘要）；历史行按运行时刻回填当时活跃批次的 topic。
function addCrawlRunTaskName(db: DB): void {
  const columns = tableColumns(db, 'crawl_runs');
  if (columns.size === 0) return;
  if (!columns.has('task_name')) db.exec('ALTER TABLE crawl_runs ADD COLUMN task_name TEXT');
  if (tableColumns(db, 'crawl_batches').size > 0) {
    tryExec(
      db,
      `UPDATE crawl_runs SET task_name = (
         SELECT b.topic FROM crawl_batches b
         WHERE b.started_at <= crawl_runs.started_at AND b.topic IS NOT NULL AND b.topic <> ''
         ORDER BY b.started_at DESC LIMIT 1)
       WHERE task_name IS NULL OR task_name = ''`,
    );
  }
}

// 关键词自动审核：新增 reviewed 列（待审=0 / 已审且保留=1），search-expand 只搜 reviewed=1。
// 历史 pending 默认 0，会被审核阶段重新过一遍（符合“把现有关键词再过滤一遍”）。
function addKeywordReviewed(db: DB): void {
  const columns = tableColumns(db, 'search_keywords');
  if (columns.size === 0) return;
  if (!columns.has('reviewed')) {
    db.exec('ALTER TABLE search_keywords ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_search_keywords_review ON search_keywords(status, reviewed)');
}

// pipeline_runs 从「只有 started_at」升级为完整运行台账：run_id / finished_at / status / note /
// error / report_json，供「每轮跑完出一份产出报告」使用。历史行按 started_at 生成确定性 run_id，
// 并标 done（无报告快照，看板会按时间窗现算）。
function extendPipelineRuns(db: DB): void {
  const columns = tableColumns(db, 'pipeline_runs');
  if (columns.size === 0) return;
  for (const [column, ddl] of [
    ['run_id', 'run_id TEXT'],
    ['finished_at', 'finished_at TEXT'],
    ['status', 'status TEXT'],
    ['note', 'note TEXT'],
    ['error', 'error TEXT'],
    ['report_json', 'report_json TEXT'],
  ] as const) {
    if (!columns.has(column)) db.exec(`ALTER TABLE pipeline_runs ADD COLUMN ${ddl}`);
  }
  // 旧行没有 run_id：用 started_at 派生一个稳定标识（同一时刻只可能有一次启动）。
  tryExec(db, "UPDATE pipeline_runs SET run_id = 'legacy-' || replace(replace(started_at,':','') ,'.','') WHERE run_id IS NULL OR run_id = ''");
  // 旧行都是已结束的历史运行（当前进程启动会新插一行），统一标 done，结束时刻用下一次启动时刻兜底。
  tryExec(
    db,
    `UPDATE pipeline_runs SET finished_at = (
       SELECT MIN(p2.started_at) FROM pipeline_runs p2 WHERE p2.started_at > pipeline_runs.started_at)
     WHERE finished_at IS NULL`,
  );
  tryExec(db, "UPDATE pipeline_runs SET status = 'done' WHERE status IS NULL OR status = ''");
  tryExec(
    db,
    `UPDATE pipeline_runs SET finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE finished_at IS NULL AND status = 'done'`,
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started ON pipeline_runs(started_at DESC)');
}

function addCrawlRetryLifecycle(db: DB): void {
  const columns = tableColumns(db, 'crawl_frontier');
  if (columns.size === 0) return;
  for (const [column, ddl] of [
    ['attempt_count', 'attempt_count INTEGER NOT NULL DEFAULT 0'],
    ['next_attempt_at', 'next_attempt_at TEXT'],
    ['last_run_id', 'last_run_id TEXT'],
    ['last_error_stage', 'last_error_stage TEXT'],
    ['last_error_code', 'last_error_code TEXT'],
    ['last_error_message', 'last_error_message TEXT'],
    ['last_error_at', 'last_error_at TEXT'],
  ] as const) {
    if (!columns.has(column)) {
      db.exec(`ALTER TABLE crawl_frontier ADD COLUMN ${ddl}`);
      columns.add(column);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_frontier_retry_dispatch
      ON crawl_frontier(status, next_attempt_at, priority DESC, depth ASC);
    CREATE TABLE IF NOT EXISTS crawl_attempts (
      attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      url_hash TEXT NOT NULL,
      domain TEXT,
      attempt_no INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      outcome TEXT,
      stage TEXT,
      error_code TEXT,
      error_message TEXT,
      duration_ms INTEGER,
      http_status INTEGER,
      UNIQUE(run_id, url_hash, attempt_no)
    );
    CREATE INDEX IF NOT EXISTS idx_crawl_attempts_run ON crawl_attempts(run_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_crawl_attempts_error ON crawl_attempts(stage, error_code);
  `);
}

function addKeywordDecisionLifecycle(db: DB): void {
  const columns = tableColumns(db, 'search_keywords');
  if (columns.size === 0) return;
  if (!columns.has('reviewed_at')) db.exec('ALTER TABLE search_keywords ADD COLUMN reviewed_at TEXT');
  if (!columns.has('drop_reason')) db.exec('ALTER TABLE search_keywords ADD COLUMN drop_reason TEXT');
  db.exec(
    `UPDATE search_keywords
     SET reviewed_at = searched_at, searched_at = NULL, drop_reason = 'legacy_filter'
     WHERE status = 'skipped' AND reviewed = 0
       AND result_count = 0 AND pages_fetched = 0
       AND searched_at IS NOT NULL AND reviewed_at IS NULL`,
  );
}

function enforceSinglePipelineRun(db: DB): void {
  if (tableColumns(db, 'pipeline_runs').size === 0) return;
  db.exec(
    `CREATE TABLE IF NOT EXISTS runtime_locks (
       scope TEXT PRIMARY KEY,
       owner_run_id TEXT NOT NULL,
       acquired_at TEXT NOT NULL
     )`,
  );
}

function repairPipelineRunFinishedAt(db: DB): void {
  if (tableColumns(db, 'pipeline_runs').size === 0) return;
  db.exec(
    `UPDATE pipeline_runs
     SET finished_at = COALESCE(
       (SELECT MIN(p2.started_at) FROM pipeline_runs p2 WHERE p2.started_at > pipeline_runs.started_at),
       strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     WHERE finished_at IS NULL AND status <> 'running'`,
  );
}

function addPublicationLedger(db: DB): void {
  const schema = readFileSync(join(HERE, 'schema.sql'), 'utf8');
  const publication = schema.match(
    /-- PUBLICATION_SCHEMA_BEGIN\s*([\s\S]*?)\s*-- PUBLICATION_SCHEMA_END/,
  )?.[1];
  if (!publication) throw new Error('publication schema block is missing from schema.sql');
  db.exec(publication);
}

function addPublicationOutboxTriggers(db: DB): void {
  const schema = readFileSync(join(HERE, 'schema.sql'), 'utf8');
  const triggers = schema.match(
    /-- PUBLICATION_OUTBOX_TRIGGERS_BEGIN\s*([\s\S]*?)\s*-- PUBLICATION_OUTBOX_TRIGGERS_END/,
  )?.[1];
  if (!triggers) throw new Error('publication outbox trigger block is missing from schema.sql');
  for (const statement of triggers.match(/CREATE TRIGGER[\s\S]*?END;/gi) ?? []) {
    const table = /\bON\s+([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(statement)?.[1];
    if (!table || tableColumns(db, table).size === 0) continue;
    tryExec(db, statement);
  }
}

function addPublicationSourceObservation(db: DB): void {
  const columns = tableColumns(db, 'publish_sources');
  if (columns.size === 0) return;
  if (!columns.has('last_source_seq')) db.exec('ALTER TABLE publish_sources ADD COLUMN last_source_seq INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('last_source_seen_at')) db.exec('ALTER TABLE publish_sources ADD COLUMN last_source_seen_at TEXT');
}

function renameIfMissingColumn(db: DB, table: 'page_labels' | 'domain_labels', requiredColumn: string): void {
  const columns = tableColumns(db, table);
  if (columns.size === 0 || columns.has(requiredColumn)) return;
  db.exec(`ALTER TABLE ${table} RENAME TO ${table}_legacy_5facet_${Date.now()}`);
}

function tableColumns(db: DB, table: string): Set<string> {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function tryExec(db: DB, sql: string): void {
  try {
    db.exec(sql);
  } catch {
  }
}
