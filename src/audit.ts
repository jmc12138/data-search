import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { settings } from './config.js';

interface RunCtx {
  runId: string;
  dir: string;
  query: string;
  phase: string;
  startedAt: string;
  counts: { search: number; fetch: number };
}

/** 详尽审计：每 run 一个目录，保存所有搜索/抓取事件（JSONL）。 */
class Audit {
  private ctx: RunCtx | null = null;

  /** 开始一次 run。baseDir 默认 settings.LOG_DIR，传参可供测试注入临时目录。 */
  startRun(query: string, phase: string, baseDir: string = settings.LOG_DIR): string {
    const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}__${phase}`;
    const dir = join(baseDir, runId);
    mkdirSync(dir, { recursive: true });
    this.ctx = {
      runId,
      dir,
      query,
      phase,
      startedAt: new Date().toISOString(),
      counts: { search: 0, fetch: 0 },
    };
    this.writeManifest();
    this.timeline(`start ${phase}: ${query}`);
    return runId;
  }

  endRun(summary: Record<string, unknown> = {}): void {
    if (!this.ctx) return;
    this.timeline('end');
    this.writeManifest(summary);
    this.ctx = null;
  }

  timeline(msg: string): void {
    if (!this.ctx) return;
    appendFileSync(join(this.ctx.dir, 'timeline.log'), `[${new Date().toISOString()}] ${msg}\n`);
  }

  logSearch(e: { iter: number; query: string; hitCount: number; sample?: string[] }): void {
    if (!this.ctx) return;
    this.ctx.counts.search++;
    appendFileSync(join(this.ctx.dir, 'search.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...e }) + '\n');
  }

  logFetch(e: { url: string; status: string; httpStatus?: number; reason?: string; links?: number }): void {
    if (!this.ctx) return;
    this.ctx.counts.fetch++;
    appendFileSync(join(this.ctx.dir, 'fetch.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...e }) + '\n');
  }

  private writeManifest(extra: Record<string, unknown> = {}): void {
    if (!this.ctx) return;
    const m = {
      runId: this.ctx.runId,
      query: this.ctx.query,
      phase: this.ctx.phase,
      startedAt: this.ctx.startedAt,
      counts: this.ctx.counts,
      ...extra,
    };
    writeFileSync(join(this.ctx.dir, 'manifest.json'), JSON.stringify(m, null, 2));
  }
}

export const audit = new Audit();
