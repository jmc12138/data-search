import { Command } from 'commander';
import pc from 'picocolors';
import { settings } from './config.js';
import { normalizeUrl, domainOf } from './normalize.js';
import { fetchPage } from './fetcher/index.js';
import { renderPage, closeBrowser } from './fetcher/render.js';
import { retrieveAndRank, type SeedUrl } from './search-agent.js';
import { agenticExpand } from './agent-expand.js';
import { audit } from './audit.js';
import { SqliteStore } from './storage/sqlite-store.js';
import { savePageArtifacts } from './storage/files.js';
import { ArgError, parseNonNegInt } from './args.js';
import type { Page } from './models.js';

/* ---------------- 工具 ---------------- */

/** 把异常转成给用户看的红字消息：ArgError 只显示 message，其它显示 stack。 */
function fatalMsg(e: unknown): string {
  if (e instanceof ArgError) return e.message;
  if (e instanceof Error) return `致命错误: ${e.stack ?? e.message}`;
  return `致命错误: ${String(e)}`;
}

function openStore(): SqliteStore {
  const store = new SqliteStore();
  store.init();
  return store;
}

/** 读 urls.txt → url 列表（第 2 列，跳过 # 注释）。 */
function readUrlsFile(urlsFile: string, fs: typeof import('node:fs')): string[] {
  return fs
    .readFileSync(urlsFile, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('\t')[1]?.trim())
    .filter((u): u is string => !!u && /^https?:\/\//i.test(u));
}

/* ---------------- search: 关键词 → 检索 → 静态抓 raw → 渲染 → 落盘 ---------------- */

async function runSearch(
  input: string,
  opts: { maxPages?: number; dir?: string; resume?: string; noRender?: boolean },
): Promise<void> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const started = Date.now();
  audit.startRun(input, opts.resume ? 'search-resume' : 'search');

  const slug =
    path.basename(path.resolve(input), path.extname(input))
      .toLowerCase().replace(/[^a-z0-9一-龥]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'search';
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = opts.resume
    ? path.resolve(opts.resume)
    : path.resolve(opts.dir || path.join('data', 'search', `${ts}__${slug}`));
  const rawDir = path.join(outDir, 'raw');
  const textDir = path.join(outDir, 'text');
  const shotDir = path.join(outDir, 'shots');

  let seedUrls: SeedUrl[];
  let kwCount = 0;
  if (opts.resume) {
    const urlsFile = path.join(outDir, 'urls.txt');
    if (!fs.existsSync(urlsFile)) {
      console.error(pc.red(`续跑失败: 找不到 ${urlsFile}`));
      process.exit(1);
    }
    seedUrls = readUrlsFile(urlsFile, fs).map((url) => ({
      url, normalizedUrl: normalizeUrl(url), domain: domainOf(url), title: '', snippet: '', score: 0,
    }));
    console.log(pc.bold(`\n=== search --resume (续跑) ===`));
    console.log(`从 ${urlsFile} 读 ${seedUrls.length} 网址\n`);
  } else {
    const absIn = path.resolve(input);
    if (!fs.existsSync(absIn)) {
      console.error(pc.red(`找不到输入文件: ${absIn}`));
      process.exit(1);
    }
    const keywords = fs
      .readFileSync(absIn, 'utf8')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#'));
    if (!keywords.length) {
      console.error(pc.red('输入文件没有有效关键词(每行一个，# 注释)。先用 expand 生成关键词'));
      process.exit(1);
    }
    kwCount = keywords.length;
    console.log(pc.bold(`\n=== search (关键词 → 检索 → 抓 raw → 渲染) ===`));
    console.log(`输入关键词: ${absIn} (${keywords.length} 条)`);
    console.log(`检索中(并发 Serper)…\n`);
    seedUrls = await retrieveAndRank(keywords);
    console.log(`搜索完成: ${keywords.length} 关键词 → ${seedUrls.length} 去重网址\n`);
    fs.mkdirSync(outDir, { recursive: true });
    if (!seedUrls.length) {
      console.error(pc.red('没搜到任何网址 — Serper 不通？'));
      fs.writeFileSync(path.join(outDir, 'urls.txt'), '', 'utf8');
      audit.endRun({ keywords: keywords.length, seeds: 0, dir: outDir });
      process.exit(1);
    }
    fs.writeFileSync(
      path.join(outDir, 'urls.txt'),
      '# rank\turl\ttitle\n' +
        seedUrls.map((s) => `${s.score || '-'}\t${s.url}\t${s.title.replace(/\s+/g, ' ').slice(0, 120)}`).join('\n') + '\n',
      'utf8',
    );
    console.log(pc.green(`✓ 网址列表(${seedUrls.length}) → ${path.join(outDir, 'urls.txt')}`));
  }

  // 去重（跳过已抓）
  const maxPages = opts.maxPages ?? seedUrls.length;
  const store = openStore();
  const allTargets = seedUrls.slice(0, maxPages).map((s) => s.url);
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
  console.log(`待抓: ${toFetch.length}/${allTargets.length}` + (cached ? ` (跳过 ${cached} 个已抓)` : ''));
  if (!toFetch.length && cached) {
    console.log(pc.green('全部已抓。'));
  }

  // ① 静态抓 raw HTML（高并发 fetch，不渲染）
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(textDir, { recursive: true });
  const pLimit = (await import('p-limit')).default;
  if (toFetch.length) {
    console.log(`\n[1/2] 静态抓取 ${toFetch.length} 个网址(并发 ${settings.CONCURRENCY})…`);
    const fetchLim = pLimit(settings.CONCURRENCY);
    let fdone = 0;
    const pages = await Promise.all(
      toFetch.map((u) =>
        fetchLim(async () => {
          const p = await fetchPage(u);
          fdone++;
          console.log(`  [${fdone}/${toFetch.length}] ${p.status === 'ok' ? pc.green('✓') : pc.red('✗')} ${u}`);
          return p;
        }),
      ),
    );
    // 落盘 raw + 静态 text + DB
    for (const p of pages) {
      const nu = normalizeUrl(p.url);
      const domain = domainOf(p.url);
      const { rawHtmlPath, textPath } = savePageArtifacts(p, nu, rawDir, textDir);
      const htmlRel = rawHtmlPath ? path.relative(process.cwd(), rawHtmlPath) : undefined;
      store.upsertPage(p, nu, domain, htmlRel);
      if (p.outboundLinks.length) store.insertLinks(store.hashOf(nu), p.outboundLinks);
      audit.logFetch({ url: p.url, status: p.status, httpStatus: p.httpStatus, reason: p.skipReason, links: p.outboundLinks.length });
    }
  }

  // ② 渲染（默认对全部 ok 页并行 JS 渲染；--no-render 跳过）
  let renderedCount = 0;
  let shotCount = 0;
  const renderOk = !opts.noRender;
  // 待渲染 = 所有 ok 页（本次新抓的 + 历史缓存 ok 的），按 url
  const okUrls: string[] = [];
  for (const u of allTargets) {
    const nu = normalizeUrl(u);
    if (store.statusOf(store.hashOf(nu)) === 'ok') okUrls.push(u);
  }
  if (renderOk && okUrls.length) {
    fs.mkdirSync(shotDir, { recursive: true });
    // 渲染断点：跳过已渲染的（shots/<hash>.png 存在），中断重跑只渲染未完成的
    let skippedRender = 0;
    const toRender = okUrls.filter((url) => {
      const hash = store.hashOf(normalizeUrl(url));
      const done = fs.existsSync(path.join(shotDir, `${hash}.png`));
      if (done) skippedRender++;
      return !done;
    });
    console.log(`\n[2/2] JS 渲染 ${toRender.length} 个 ok 页(跳过 ${skippedRender} 已渲染，并发 ${settings.RENDER_CONCURRENCY}${settings.RENDER_WAIT_MS ? `，每页等 ${settings.RENDER_WAIT_MS}ms` : ''})…`);
    const renderLim = pLimit(settings.RENDER_CONCURRENCY);
    let rdone = 0;
    const BATCH = Math.max(10, settings.RENDER_CONCURRENCY * 5); // 每批页数：批间重启浏览器释放内存，防长任务 OOM
    try {
      for (let i = 0; i < toRender.length; i += BATCH) {
        const batch = toRender.slice(i, i + BATCH);
        await Promise.all(
          batch.map((url) =>
            renderLim(async () => {
              try {
                const r = await renderPage(url, { screenshot: true, waitMs: settings.RENDER_WAIT_MS });
                const nu = normalizeUrl(url);
                const hash = store.hashOf(nu);
                // 渲染成功且拿到正文 → 回写 DB（统一数据源为 DB，txt/截图只当产物）
                if (r.page.status === 'ok' && r.page.text) store.updateRenderedPage(nu, r.page);
                if (r.page.text) fs.writeFileSync(path.join(textDir, `${hash}.txt`), r.page.text, 'utf8');
                if (r.screenshot) {
                  fs.writeFileSync(path.join(shotDir, `${hash}.png`), r.screenshot);
                  shotCount++;
                }
                renderedCount++;
              } catch {
                /* 渲染失败保留静态正文（下次重跑会重试，因无 shot） */
              }
              rdone++;
              console.log(`  [${rdone}/${toRender.length}] ${url}`);
            }),
          ),
        );
        // 批间关闭并重启浏览器，释放 Chromium 内存，防止长任务累积 OOM
        if (i + BATCH < toRender.length) {
          await closeBrowser();
          console.log(pc.gray(`  --- 已渲染 ${rdone}/${toRender.length}，重启浏览器释放内存 ---`));
        }
      }
    } finally {
      await closeBrowser();
    }
  } else if (!renderOk) {
    console.log(pc.gray('\n[2/2] 跳过渲染(--no-render)，只保留静态 raw'));
  }
  // fetched/skipped 明细（含渲染后状态）
  const stats = store.pageStats();
  store.close();

  console.log(pc.bold(`\n--- search 结果 ---`));
  console.log(`网址: ${seedUrls.length} | DB 页面: ${stats.pages} (ok=${stats.ok} skipped=${stats.skipped})` + (cached ? ` | 本次跳过已抓 ${cached}` : ''));
  if (renderOk) console.log(`渲染: ${renderedCount} 页 | 截图 ${shotCount} 张`);
  console.log(pc.bold(`产物目录: ${outDir}`));
  console.log(pc.gray(`耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`));
  if (stats.skipped > 0) {
    console.log(pc.gray(`中断续跑: npm run dev -- search ${input} --resume ${outDir}`));
  }
  audit.endRun({ keywords: kwCount, seeds: seedUrls.length, pages: stats.pages, ok: stats.ok, skipped: stats.skipped, rendered: renderedCount, shots: shotCount, cached, dir: outDir });
}

/* ---------------- expand: 提示词 txt → agentic 扩展关键词 ---------------- */

async function runExpand(
  input: string,
  opts: { output?: string; maxTurns?: number; webSearch?: boolean },
): Promise<void> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const started = Date.now();
  audit.startRun(input, 'expand-agentic');

  const absIn = path.resolve(input);
  if (!fs.existsSync(absIn)) {
    console.error(pc.red(`找不到输入文件: ${absIn}`));
    process.exit(1);
  }
  const raw = fs.readFileSync(absIn, 'utf-8');
  if (!raw.trim()) {
    console.error(pc.red('输入文件为空（应是一段需求提示词）'));
    process.exit(1);
  }

  const maxTurns = opts.maxTurns ?? settings.AGENT_MAX_TURNS;
  console.log(pc.bold(`\n=== expand (Claude Code agent + DeepSeek v4-pro) ===`));
  console.log(`输入提示词: ${absIn} (${raw.length} 字符)`);
  console.log(`WebSearch: ${opts.webSearch === false ? '禁用' : '允许'} | maxTurns: ${maxTurns} | 预算上限: $${settings.AGENT_MAX_BUDGET_USD}`);
  console.log(pc.gray('agent 运行中(多轮推理，可能 1-3 分钟)…\n'));

  const r = await agenticExpand(raw, {
    maxTurns,
    allowWebSearch: opts.webSearch !== false,
  });
  const kws = r.keywords;
  if (!kws.length) {
    console.error(pc.red(`✗ 扩展出 0 条关键词（agent 失败/超预算/超时）。rawResult: ${r.rawResult.slice(0, 200)}`));
    audit.endRun({ keywords: 0, cost: r.costUsd, numTurns: r.numTurns });
    process.exit(1); // 非零退出码，便于上层脚本发现失败（不写空文件）
  }

  const outPath = opts.output
    ? path.resolve(opts.output)
    : path.join(path.dirname(absIn), path.basename(absIn, path.extname(absIn)) + '.expanded.txt');
  fs.writeFileSync(outPath, kws.join('\n') + '\n', 'utf-8');

  console.log(pc.green(`\n✓ 扩展 ${kws.length} 条 → ${outPath}`));
  console.log(pc.gray('预览(前 24):'));
  kws.slice(0, 24).forEach((k, i) => console.log(`  ${i + 1}. ${k}`));
  console.log(pc.gray(`agent: ${r.numTurns} 轮 | $${r.costUsd.toFixed(4)} | ${(r.durationMs / 1000).toFixed(1)}s`));
  audit.endRun({ keywords: kws.length, cost: r.costUsd, numTurns: r.numTurns });
}

/* ---------------- main ---------------- */

async function main(): Promise<void> {
  const program = new Command();
  program.name('data-search').description('关键词扩展 + 网页爬取').version('0.1.0');

  program
    .command('search <input>')
    .description('关键词 txt → 检索 → 静态抓 raw → JS 渲染全部(正文+截图)。--no-render 只抓 raw 不渲染')
    .option('--max-pages <n>', '最多抓取页数(默认抓全部搜到的)')
    .option('--dir <path>', '产物目录(默认 data/search/<ts>__<slug>)')
    .option('--resume <dir>', '续跑: 从已有产物目录的 urls.txt 继续')
    .option('--no-render', '只静态抓 raw，不 JS 渲染(快，但 JS 页正文少)')
    .action(
      async (input: string, opts: { maxPages?: string; dir?: string; resume?: string; render?: boolean }) => {
        try {
          const maxPages = opts.maxPages !== undefined ? parseNonNegInt(opts.maxPages, '--max-pages') : undefined;
          await runSearch(input, {
            maxPages,
            dir: opts.dir,
            resume: opts.resume,
            // commander 把 `--no-render` 存成 opts.render=false（默认 true）
            noRender: opts.render === false,
          });
        } catch (e) {
          console.error(pc.red(fatalMsg(e)));
          process.exit(1);
        }
      },
    );

  program
    .command('expand <input>')
    .description('需求提示词 txt → Claude Code agent + DeepSeek v4-pro 自主扩展关键词 → 写 <input>.expanded.txt')
    .option('-o, --output <path>', '输出文件路径(默认 <input>.expanded.txt)')
    .option('--max-turns <n>', `agent 最大轮数(默认 ${settings.AGENT_MAX_TURNS})`)
    .option('--no-web-search', '禁用 WebSearch(省费用)')
    .action(
      async (input: string, opts: { output?: string; maxTurns?: string; webSearch?: boolean }) => {
        try {
          const maxTurns = opts.maxTurns !== undefined ? parseNonNegInt(opts.maxTurns, '--max-turns') : undefined;
          await runExpand(input, {
            output: opts.output,
            maxTurns,
            webSearch: opts.webSearch,
          });
        } catch (e) {
          console.error(pc.red(fatalMsg(e)));
          process.exit(1);
        }
      },
    );

  program.parse();
}

main().catch((e) => {
  console.error(pc.red(`致命错误: ${e.stack ?? e}`));
  process.exit(1);
});
