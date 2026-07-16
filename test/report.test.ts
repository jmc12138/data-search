import { describe, it, expect } from 'vitest';
import { renderRunsText, renderRunsHtml, renderRunsCsv, parseReportArgs } from '../src/report.js';
import type { CrawlRunRecord } from '../src/crawl/metrics-store.js';
import { ArgError } from '../src/args.js';

const run = (over: Partial<CrawlRunRecord> = {}): CrawlRunRecord => ({
  runId: 'run-1',
  mode: 'focused',
  startedAt: '2026-07-16T00:00:00.000Z',
  finishedAt: '2026-07-16T00:00:12.500Z',
  durationMs: 12500,
  seeds: 3,
  maxPages: 100,
  fetched: 20,
  ok: 19,
  keep: 12,
  asset: 5,
  discovery: 7,
  enqueued: 40,
  blocked: 2,
  skipped: 1,
  harvestRate: 0.6,
  keepBySource: { seed: 3, outlink: 9 },
  byDepth: { 0: { fetched: 3, keep: 3 }, 1: { fetched: 17, keep: 9 } },
  note: '分类 glm-5.2 | 语义 BGE-M3 | robots 开',
  ...over,
});

describe('report 渲染', () => {
  it('text: 空记录给出提示', () => {
    expect(renderRunsText([])).toContain('暂无运行记录');
  });

  it('text: 含表头与关键指标、harvest 百分比、分深度摘要', () => {
    const s = renderRunsText([run()]);
    expect(s).toContain('harvest');
    expect(s).toContain('60.0%');
    expect(s).toContain('focused');
    expect(s).toContain('d0=100.0%');
    expect(s).toContain('seed=3');
  });

  it('html: 合法结构且对渲染字段的特殊字符转义', () => {
    const s = renderRunsHtml([run({ startedAt: 'a<b>&c' })]);
    expect(s).toContain('<!doctype html>');
    expect(s).toContain('<table>');
    expect(s).toContain('共 1 轮');
    expect(s).toContain('<td>a&lt;b&gt;&amp;c</td>');
    expect(s).not.toContain('<td>a<b>&c</td>');
  });

  it('csv: 表头 + 一行，逗号字段被引号包裹', () => {
    const s = renderRunsCsv([run({ note: 'x,y' })]);
    const lines = s.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0].startsWith('run_id,mode,started_at')).toBe(true);
    expect(lines[1]).toContain('"x,y"');
    expect(lines[1]).toContain('0.6000');
  });
});

describe('parseReportArgs', () => {
  it('默认 text，--html/--csv 切换格式', () => {
    expect(parseReportArgs([]).format).toBe('text');
    expect(parseReportArgs(['--html']).format).toBe('html');
    expect(parseReportArgs(['--csv']).format).toBe('csv');
    expect(parseReportArgs(['--format', 'html']).format).toBe('html');
  });

  it('--db/--limit/--out 解析', () => {
    const a = parseReportArgs(['--db', '/tmp/x.db', '--limit', '5', '--out', '/tmp/o.html', '--html']);
    expect(a.db).toBe('/tmp/x.db');
    expect(a.limit).toBe(5);
    expect(a.out).toBe('/tmp/o.html');
    expect(a.format).toBe('html');
  });

  it('非法 --format / --limit 抛 ArgError', () => {
    expect(() => parseReportArgs(['--format', 'pdf'])).toThrow(ArgError);
    expect(() => parseReportArgs(['--limit', '0'])).toThrow(ArgError);
  });
});
