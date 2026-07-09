import { mkdirSync, appendFileSync, writeFileSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { settings } from './config.js';

interface RunCtx {
  runId: string;
  dir: string;
  query: string;
  phase: string;
  startedAt: string;
  counts: { llm: number; search: number; fetch: number };
}

interface LlmEvent {
  model: string;
  purpose: string;
  input: unknown;
  output: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** 详尽审计：每 run 一个目录，保存所有 LLM/搜索/抓取的输入输出。 */
class Audit {
  private ctx: RunCtx | null = null;

  startRun(query: string, phase: string): string {
    const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}__${phase}`;
    const dir = join(settings.LOG_DIR, runId);
    mkdirSync(join(dir, 'llm'), { recursive: true });
    this.ctx = {
      runId,
      dir,
      query,
      phase,
      startedAt: new Date().toISOString(),
      counts: { llm: 0, search: 0, fetch: 0 },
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

  get active(): boolean {
    return this.ctx !== null;
  }

  timeline(msg: string): void {
    if (!this.ctx) return;
    appendFileSync(join(this.ctx.dir, 'timeline.log'), `[${new Date().toISOString()}] ${msg}\n`);
  }

  /** 保存一次 LLM 调用的完整输入(prompt)+输出(response)。 */
  logLlm(e: LlmEvent): void {
    if (!this.ctx) return;
    const id = String(this.ctx.counts.llm).padStart(4, '0');
    this.ctx.counts.llm++;
    const file = join(this.ctx.dir, 'llm', `${id}_${e.model}_${e.purpose}.json`);
    writeFileSync(
      file,
      JSON.stringify({ model: e.model, purpose: e.purpose, input: e.input, output: e.output, usage: e.usage }, null, 2),
    );
    appendFileSync(
      join(this.ctx.dir, 'analyze.jsonl'),
      JSON.stringify({ id, model: e.model, purpose: e.purpose, usage: e.usage, file: `llm/${id}_${e.model}_${e.purpose}.json` }) + '\n',
    );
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

export function listRuns(): string[] {
  if (!existsSync(settings.LOG_DIR)) return [];
  return readdirSync(settings.LOG_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
}

export function readManifest(runId: string): unknown | null {
  const p = join(settings.LOG_DIR, runId, 'manifest.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

export function runFiles(runId: string): Record<string, string> {
  const dir = join(settings.LOG_DIR, runId);
  const out: Record<string, string> = {};
  for (const f of ['manifest.json', 'timeline.log', 'search.jsonl', 'fetch.jsonl', 'analyze.jsonl']) {
    const p = join(dir, f);
    if (existsSync(p)) out[f] = p;
  }
  return out;
}
