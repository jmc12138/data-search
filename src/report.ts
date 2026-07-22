import Database from 'better-sqlite3';
import pc from 'picocolors';
import { writeFileSync } from 'node:fs';
import { settings } from './config.js';
import { applySchema } from './storage/schema.js';
import { MetricsStore, type CrawlRunRecord } from './crawl/metrics-store.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { isMainModule } from './main-module.js';

export type ReportFormat = 'text' | 'html' | 'csv';

export interface ReportArgs {
  db: string;
  limit: number;
  format: ReportFormat;
  out?: string;
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/** 分深度 harvest 摘要（d0=xx% d1=xx% …），供表格单元用。 */
function depthSummary(byDepth: CrawlRunRecord['byDepth']): string {
  const depths = Object.keys(byDepth).map(Number).sort((a, b) => a - b);
  return depths
    .map((d) => {
      const x = byDepth[d];
      return `d${d}=${pct(x.fetched ? x.keep / x.fetched : 0)}`;
    })
    .join(' ');
}

function sourceSummary(keepBySource: CrawlRunRecord['keepBySource']): string {
  return Object.entries(keepBySource)
    .map(([s, c]) => `${s}=${c}`)
    .join(' ');
}

const TEXT_COLUMNS: Array<{ header: string; get: (r: CrawlRunRecord) => string }> = [
  { header: '开始时间', get: (r) => r.startedAt.replace('T', ' ').slice(0, 19) },
  { header: '模式', get: (r) => r.mode },
  { header: '抓取', get: (r) => String(r.fetched) },
  { header: 'keep', get: (r) => String(r.keep) },
  { header: 'harvest', get: (r) => pct(r.harvestRate) },
  { header: '资产', get: (r) => String(r.asset) },
  { header: '发现', get: (r) => String(r.discovery) },
  { header: '入队', get: (r) => String(r.enqueued) },
  { header: 'robots拦', get: (r) => String(r.blocked) },
  { header: '跳过', get: (r) => String(r.skipped) },
  { header: '耗时s', get: (r) => (r.durationMs / 1000).toFixed(1) },
  { header: 'keep来源', get: (r) => sourceSummary(r.keepBySource) },
  { header: '分深度harvest', get: (r) => depthSummary(r.byDepth) },
];

/** 每个中文字符宽度算 2，用于等宽对齐。 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += ch.charCodeAt(0) > 0xff ? 2 : 1;
  return w;
}

function padTo(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

export function renderRunsText(runs: CrawlRunRecord[]): string {
  if (!runs.length) return '暂无运行记录（先跑一次 npm run focus-crawl）。';
  const rows = runs.map((r) => TEXT_COLUMNS.map((c) => c.get(r)));
  const widths = TEXT_COLUMNS.map((c, i) =>
    Math.max(displayWidth(c.header), ...rows.map((row) => displayWidth(row[i]))),
  );
  const line = (cells: string[]) => cells.map((c, i) => padTo(c, widths[i])).join('  ');
  const header = line(TEXT_COLUMNS.map((c) => c.header));
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  return [header, sep, ...rows.map(line)].join('\n');
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderRunsHtml(runs: CrawlRunRecord[]): string {
  const head = TEXT_COLUMNS.map((c) => `<th>${esc(c.header)}</th>`).join('');
  const body = runs
    .map(
      (r) =>
        '<tr>' + TEXT_COLUMNS.map((c) => `<td>${esc(c.get(r))}</td>`).join('') + '</tr>',
    )
    .join('\n');
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>focus-crawl 运行指标</title>
<style>
  body { font-family: -apple-system, "Segoe UI", sans-serif; margin: 24px; color: #222; }
  h1 { font-size: 18px; }
  table { border-collapse: collapse; font-size: 13px; }
  th, td { border: 1px solid #ddd; padding: 4px 8px; text-align: right; white-space: nowrap; }
  th { background: #f5f5f5; }
  td:first-child, td:nth-child(2), td:nth-last-child(2), td:last-child { text-align: left; }
  tr:nth-child(even) td { background: #fafafa; }
</style>
</head>
<body>
<h1>focus-crawl 运行指标（共 ${runs.length} 轮）</h1>
<table>
<thead><tr>${head}</tr></thead>
<tbody>
${body}
</tbody>
</table>
</body>
</html>`;
}

const CSV_COLUMNS: Array<{ header: string; get: (r: CrawlRunRecord) => string | number }> = [
  { header: 'run_id', get: (r) => r.runId },
  { header: 'mode', get: (r) => r.mode },
  { header: 'started_at', get: (r) => r.startedAt },
  { header: 'finished_at', get: (r) => r.finishedAt },
  { header: 'duration_ms', get: (r) => r.durationMs },
  { header: 'seeds', get: (r) => r.seeds },
  { header: 'max_pages', get: (r) => r.maxPages },
  { header: 'fetched', get: (r) => r.fetched },
  { header: 'ok', get: (r) => r.ok },
  { header: 'keep', get: (r) => r.keep },
  { header: 'asset', get: (r) => r.asset },
  { header: 'discovery', get: (r) => r.discovery },
  { header: 'enqueued', get: (r) => r.enqueued },
  { header: 'blocked', get: (r) => r.blocked },
  { header: 'skipped', get: (r) => r.skipped },
  { header: 'harvest_rate', get: (r) => r.harvestRate.toFixed(4) },
  { header: 'keep_by_source', get: (r) => sourceSummary(r.keepBySource) },
  { header: 'note', get: (r) => r.note ?? '' },
];

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function renderRunsCsv(runs: CrawlRunRecord[]): string {
  const header = CSV_COLUMNS.map((c) => c.header).join(',');
  const rows = runs.map((r) => CSV_COLUMNS.map((c) => csvCell(c.get(r))).join(','));
  return [header, ...rows].join('\n');
}

export function renderRuns(runs: CrawlRunRecord[], format: ReportFormat): string {
  if (format === 'html') return renderRunsHtml(runs);
  if (format === 'csv') return renderRunsCsv(runs);
  return renderRunsText(runs);
}

export function runReport(args: ReportArgs): string {
  const db = new Database(args.db, { readonly: false, fileMustExist: false });
  db.pragma('busy_timeout = 5000');
  applySchema(db, { readOnly: true });
  const runs = new MetricsStore(db).listRuns(args.limit);
  db.close();
  const output = renderRuns(runs, args.format);
  if (args.out) {
    writeFileSync(args.out, output, 'utf8');
    console.log(pc.green(`已写入 ${args.out}（${runs.length} 轮，${args.format}）`));
  } else {
    console.log(output);
  }
  return output;
}

export function parseReportArgs(argv: string[]): ReportArgs {
  const a: ReportArgs = { db: settings.DB_PATH, limit: 50, format: 'text' };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--out') a.out = parseRequiredString(argv[++i], '--out');
    else if (t === '--html') a.format = 'html';
    else if (t === '--csv') a.format = 'csv';
    else if (t === '--format') {
      const v = parseRequiredString(argv[++i], '--format');
      if (v !== 'text' && v !== 'html' && v !== 'csv') {
        throw new ArgError(`--format 必须是 text/html/csv，收到: ${v}`);
      }
      a.format = v;
    }
  }
  if (a.limit < 1) throw new ArgError('--limit 必须大于 0');
  return a;
}

function main(): void {
  runReport(parseReportArgs(process.argv.slice(2)));
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  }
}
