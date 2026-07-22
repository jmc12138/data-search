import { Command } from 'commander';
import pc from 'picocolors';
import { settings } from './config.js';
import { normalizeUrl, domainOf } from './normalize.js';
import { fetchPage } from './fetcher/index.js';
import { renderPage, closeBrowser } from './fetcher/render.js';
import { retrieveAndRank, type SeedUrl } from './search-agent.js';
import { agenticExpand } from './agent-expand.js';
import { recordAgentSpend } from './llm/budget.js';
import { audit } from './audit.js';
import { SqliteStore } from './storage/sqlite-store.js';
import type { Store } from './storage/store.js';
import { savePageArtifacts } from './storage/files.js';
import { ArgError, parseNonNegInt } from './args.js';
import { proxychainsStatus, reexecWithProxychainsIfNeeded } from './proxychains.js';
import { readUrlsFile } from './url-input.js';

function fatalMsg(e: unknown): string {
  if (e instanceof ArgError) return e.message;
  if (e instanceof Error) return `致命错误: ${e.stack ?? e.message}`;
  return `致命错误: ${String(e)}`;
}

function openStore(): Store {
  const store = new SqliteStore();
  store.init();
  return store;
}

interface CrawlOpts {
  mode: 'search' | 'search-resume' | 'crawl-urls';
  input: string;
  seedUrls: SeedUrl[];
  kwCount: number;
  outDir: string;
  maxPages?: number;
  noRender?: boolean;
}

async function crawlSeeds(opts: CrawlOpts): Promise<void> {
  const fs = await import('node:fs');
  const fsp = await import('node:fs/promises');
  const path = await import('node:path');
  const started = Date.now();
  audit.startRun(opts.input, opts.mode);
  const rawDir = path.join(opts.outDir, 'raw');
  const textDir = path.join(opts.outDir, 'text');
  const shotDir = path.join(opts.outDir, 'shots');

  fs.mkdirSync(opts.outDir, { recursive: true });
  if (opts.mode === 'crawl-urls') {
    fs.writeFileSync(
      path.join(opts.outDir, 'urls.txt'),
      '# rank\turl\ttitle\n' + opts.seedUrls.map((s, i) => `${i + 1}\t${s.url}\t${s.title}`).join('\n') + '\n',
      'utf8',
    );
  }

  const maxPages = opts.maxPages ?? opts.seedUrls.length;
  const store = openStore();
  const allTargets = opts.seedUrls.slice(0, maxPages).map((s) => s.url);
  const toFetch: string[] = [];
  let cached = 0;
  for (const u of allTargets) {
    const nu = normalizeUrl(u);
    if (store.hasFreshPage(store.hashOf(nu), settings.PAGE_TTL_HOURS)) {
      cached++;
      continue;
    }
    toFetch.push(u);
  }
  console.log(`待抓: ${toFetch.length}/${allTargets.length} | ${proxychainsStatus()}` + (cached ? ` | 跳过 ${cached} 个已抓` : ''));

  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(textDir, { recursive: true });
  const pLimit = (await import('p-limit')).default;
  if (toFetch.length) {
    console.log(`\n[1/2] 静态抓取 ${toFetch.length} 个网址(并发 ${settings.CONCURRENCY})…`);
    const fetchLim = pLimit(settings.CONCURRENCY);
    let fdone = 0;
    const fetchBatchSize = settings.CONCURRENCY;
    for (let i = 0; i < toFetch.length; i += fetchBatchSize) {
      const batch = toFetch.slice(i, i + fetchBatchSize);
      await Promise.all(
        batch.map((u) =>
          fetchLim(async () => {
            const p = await fetchPage(u);
            const nu = normalizeUrl(p.url);
            const domain = domainOf(p.url);
            const { rawHtmlPath } = await savePageArtifacts(p, nu, rawDir, textDir);
            p.rawHtml = undefined; // 落盘后尽早释放大 HTML 字符串
            const htmlRel = rawHtmlPath ? path.relative(process.cwd(), rawHtmlPath) : undefined;
            store.upsertPage(p, nu, domain, htmlRel);
            if (p.outboundLinks.length) store.insertLinks(store.hashOf(nu), p.outboundLinks);
            audit.logFetch({ url: p.url, status: p.status, httpStatus: p.httpStatus, reason: p.skipReason, links: p.outboundLinks.length });
            fdone++;
            console.log(`  [${fdone}/${toFetch.length}] ${p.status === 'ok' ? pc.green('✓') : pc.red('✗')} ${u}`);
          }),
        ),
      );
    }
  }

  let renderedCount = 0;
  let shotCount = 0;
  const renderOk = !opts.noRender;
  const okUrls: string[] = [];
  for (const u of allTargets) {
    const nu = normalizeUrl(u);
    if (store.statusOf(store.hashOf(nu)) === 'ok') okUrls.push(u);
  }
  if (renderOk && okUrls.length) {
    fs.mkdirSync(shotDir, { recursive: true });
    let skippedRender = 0;
    const toRender = okUrls.filter((url) => {
      const hash = store.hashOf(normalizeUrl(url));
      const done = fs.existsSync(path.join(shotDir, `${hash}.jpg`)) || fs.existsSync(path.join(shotDir, `${hash}.png`));
      if (done) skippedRender++;
      return !done;
    });
    console.log(`\n[2/2] JS 渲染 ${toRender.length} 个 ok 页(跳过 ${skippedRender} 已渲染，并发 ${settings.RENDER_CONCURRENCY})…`);
    const renderLim = pLimit(settings.RENDER_CONCURRENCY);
    let rdone = 0;
    const batchSize = Math.max(10, settings.RENDER_CONCURRENCY * 5);
    try {
      for (let i = 0; i < toRender.length; i += batchSize) {
        const batch = toRender.slice(i, i + batchSize);
        await Promise.all(
          batch.map((url) =>
            renderLim(async () => {
              try {
                const r = await renderPage(url, { screenshot: true, waitMs: settings.RENDER_WAIT_MS });
                const nu = normalizeUrl(url);
                const hash = store.hashOf(nu);
                if (r.page.status === 'ok' && r.page.text) store.updateRenderedPage(nu, r.page);
                if (r.page.text) await fsp.writeFile(path.join(textDir, `${hash}.txt`), r.page.text, 'utf8');
                if (r.screenshot) {
                  await fsp.writeFile(path.join(shotDir, `${hash}.jpg`), r.screenshot);
                  shotCount++;
                }
                renderedCount++;
              } catch {
                /* 渲染失败保留静态正文 */
              }
              rdone++;
              console.log(`  [${rdone}/${toRender.length}] ${url}`);
            }),
          ),
        );
        if (i + batchSize < toRender.length) await closeBrowser();
      }
    } finally {
      await closeBrowser();
    }
  } else if (!renderOk) {
    console.log(pc.gray('\n[2/2] 跳过渲染(--no-render)，只保留静态 raw'));
  }

  const stats = store.pageStats();
  store.close();
  console.log(pc.bold(`\n--- ${opts.mode} 结果 ---`));
  console.log(`网址: ${opts.seedUrls.length} | DB 页面: ${stats.pages} (ok=${stats.ok} skipped=${stats.skipped})` + (cached ? ` | 本次跳过已抓 ${cached}` : ''));
  if (renderOk) console.log(`渲染: ${renderedCount} 页 | 截图 ${shotCount} 张`);
  console.log(pc.bold(`产物目录: ${opts.outDir}`));
  console.log(pc.gray(`耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`));
  audit.endRun({ keywords: opts.kwCount, seeds: opts.seedUrls.length, pages: stats.pages, ok: stats.ok, skipped: stats.skipped, rendered: renderedCount, shots: shotCount, cached, dir: opts.outDir });
}

async function runSearch(
  input: string,
  opts: { maxPages?: number; dir?: string; resume?: string; noRender?: boolean },
): Promise<void> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const slug =
    path.basename(path.resolve(input), path.extname(input))
      .toLowerCase().replace(/[^a-z0-9一-龥]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'search';
  const outDir = opts.resume
    ? path.resolve(opts.resume)
    : path.resolve(opts.dir || path.join('data', 'search', `${ts}__${slug}`));

  if (opts.resume) {
    reexecWithProxychainsIfNeeded();
    const urlsFile = path.join(outDir, 'urls.txt');
    if (!fs.existsSync(urlsFile)) throw new ArgError(`续跑失败: 找不到 ${urlsFile}`);
    const seedUrls = readUrlsFile(urlsFile, fs).map((url) => ({ url, normalizedUrl: normalizeUrl(url), domain: domainOf(url), title: '', snippet: '', score: 0 }));
    console.log(pc.bold(`\n=== search --resume (续跑) ===\n从 ${urlsFile} 读 ${seedUrls.length} 网址\n`));
    await crawlSeeds({ mode: 'search-resume', input, seedUrls, kwCount: 0, outDir, maxPages: opts.maxPages, noRender: opts.noRender });
    return;
  }

  const absIn = path.resolve(input);
  if (!fs.existsSync(absIn)) throw new ArgError(`找不到输入文件: ${absIn}`);
  const keywords = fs.readFileSync(absIn, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
  if (!keywords.length) throw new ArgError('输入文件没有有效关键词(每行一个，# 注释)。先用 expand 生成关键词');
  console.log(pc.bold(`\n=== search (关键词 → 检索 → 抓 raw → 渲染) ===`));
  console.log(`输入关键词: ${absIn} (${keywords.length} 条)`);
  const seedUrls = await retrieveAndRank(keywords);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'urls.txt'),
    '# rank\turl\ttitle\n' + seedUrls.map((s) => `${s.score || '-'}\t${s.url}\t${s.title.replace(/\s+/g, ' ').slice(0, 120)}`).join('\n') + '\n',
    'utf8',
  );
  console.log(pc.green(`✓ 网址列表(${seedUrls.length}) → ${path.join(outDir, 'urls.txt')}`));
  const resumeArgs = [process.argv[0], process.argv[1], 'search', input, '--resume', outDir];
  if (opts.maxPages !== undefined) resumeArgs.push('--max-pages', String(opts.maxPages));
  if (opts.noRender) resumeArgs.push('--no-render');
  reexecWithProxychainsIfNeeded(resumeArgs);
  await crawlSeeds({ mode: 'search', input, seedUrls, kwCount: keywords.length, outDir, maxPages: opts.maxPages, noRender: opts.noRender });
}

async function runCrawlUrls(input: string, opts: { maxPages?: number; dir?: string; noRender?: boolean }): Promise<void> {
  reexecWithProxychainsIfNeeded();
  const fs = await import('node:fs');
  const path = await import('node:path');
  const absIn = path.resolve(input);
  if (!fs.existsSync(absIn)) throw new ArgError(`找不到 URL 文件: ${absIn}`);
  const urls = readUrlsFile(absIn, fs);
  if (!urls.length) throw new ArgError(`URL 文件没有有效 http(s) URL: ${absIn}`);
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.resolve(opts.dir || path.join('data', 'search', `${ts}__urls`));
  const seedUrls = urls.map((url, i) => ({ url, normalizedUrl: normalizeUrl(url), domain: domainOf(url), title: '', snippet: '', score: i + 1 }));
  console.log(pc.bold(`\n=== crawl-urls (urls.txt → 抓 raw → 渲染) ===`));
  console.log(`输入 URL: ${absIn} (${seedUrls.length} 条，已去重；跳过 Serper)`);
  await crawlSeeds({ mode: 'crawl-urls', input: absIn, seedUrls, kwCount: 0, outDir, maxPages: opts.maxPages, noRender: opts.noRender });
}

async function runExpand(
  input: string,
  opts: { output?: string; maxTurns?: number; webSearch?: boolean; db?: string },
): Promise<void> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const started = Date.now();
  audit.startRun(input, 'expand-agentic');

  const absIn = path.resolve(input);
  if (!fs.existsSync(absIn)) throw new ArgError(`找不到输入文件: ${absIn}`);
  const raw = fs.readFileSync(absIn, 'utf-8');
  if (!raw.trim()) throw new ArgError('输入文件为空（应是一段需求提示词）');

  const maxTurns = opts.maxTurns ?? settings.AGENT_MAX_TURNS;
  console.log(pc.bold(`\n=== expand (Claude Code agent + DeepSeek v4-pro) ===`));
  console.log(`输入提示词: ${absIn} (${raw.length} 字符)`);
  console.log(`WebSearch: ${opts.webSearch === false ? '禁用' : '允许'} | maxTurns: ${maxTurns} | 预算上限: $${settings.AGENT_MAX_BUDGET_USD}`);

  const r = await agenticExpand(raw, {
    maxTurns,
    allowWebSearch: opts.webSearch !== false,
  });
  recordAgentSpend(opts.db ?? settings.DB_PATH, r.costUsd); // agent 花费落 llm_spend（失败也要记，钱已花出）
  const kws = r.keywords;
  if (!kws.length) throw new Error(`扩展出 0 条关键词（agent 失败/超预算/超时）。rawResult: ${r.rawResult.slice(0, 200)}`);

  const outPath = opts.output
    ? path.resolve(opts.output)
    : path.join(path.dirname(absIn), path.basename(absIn, path.extname(absIn)) + '.expanded.txt');
  fs.writeFileSync(outPath, kws.join('\n') + '\n', 'utf-8');
  console.log(pc.green(`\n✓ 扩展 ${kws.length} 条 → ${outPath}`));
  console.log(pc.gray(`agent: ${r.numTurns} 轮 | $${r.costUsd.toFixed(4)} | ${((Date.now() - started) / 1000).toFixed(1)}s`));
  audit.endRun({ keywords: kws.length, cost: r.costUsd, numTurns: r.numTurns });
}

async function main(): Promise<void> {
  const program = new Command();
  program.name('data-search').description('关键词扩展 + 网页爬取').version('0.1.0');

  program
    .command('search <input>')
    .description('关键词 txt → Serper 检索 → proxychains 抓取 → JS 渲染')
    .option('--max-pages <n>', '最多抓取页数(默认抓全部搜到的)')
    .option('--dir <path>', '产物目录(默认 data/search/<ts>__<slug>)')
    .option('--resume <dir>', '续跑: 从已有产物目录的 urls.txt 继续')
    .option('--no-render', '只静态抓 raw，不 JS 渲染')
    .action(async (input: string, opts: { maxPages?: string; dir?: string; resume?: string; render?: boolean }) => {
      try {
        const maxPages = opts.maxPages !== undefined ? parseNonNegInt(opts.maxPages, '--max-pages') : undefined;
        await runSearch(input, { maxPages, dir: opts.dir, resume: opts.resume, noRender: opts.render === false });
      } catch (e) {
        console.error(pc.red(fatalMsg(e)));
        process.exit(1);
      }
    });

  program
    .command('crawl-urls [input]')
    .description('从 urls.txt 直接抓取网页，跳过 Serper（默认 data/urls.txt）')
    .option('--max-pages <n>', '最多抓取页数')
    .option('--dir <path>', '产物目录(默认 data/search/<ts>__urls)')
    .option('--no-render', '只静态抓 raw，不 JS 渲染')
    .action(async (input: string | undefined, opts: { maxPages?: string; dir?: string; render?: boolean }) => {
      try {
        const maxPages = opts.maxPages !== undefined ? parseNonNegInt(opts.maxPages, '--max-pages') : undefined;
        await runCrawlUrls(input ?? 'data/urls.txt', { maxPages, dir: opts.dir, noRender: opts.render === false });
      } catch (e) {
        console.error(pc.red(fatalMsg(e)));
        process.exit(1);
      }
    });

  program
    .command('expand <input>')
    .description('需求提示词 txt → Claude Code agent + DeepSeek v4-pro 自主扩展关键词')
    .option('-o, --output <path>', '输出文件路径(默认 <input>.expanded.txt)')
    .option('--max-turns <n>', `agent 最大轮数(默认 ${settings.AGENT_MAX_TURNS})`)
    .option('--no-web-search', '禁用 WebSearch')
    .option('--db <path>', `agent 花费落账的 SQLite(默认 ${settings.DB_PATH})`)
    .action(async (input: string, opts: { output?: string; maxTurns?: string; webSearch?: boolean; db?: string }) => {
      try {
        const maxTurns = opts.maxTurns !== undefined ? parseNonNegInt(opts.maxTurns, '--max-turns') : undefined;
        await runExpand(input, { output: opts.output, maxTurns, webSearch: opts.webSearch, db: opts.db });
      } catch (e) {
        console.error(pc.red(fatalMsg(e)));
        process.exit(1);
      }
    });

  program.parse();
}

main().catch((e) => {
  console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
  process.exit(1);
});
