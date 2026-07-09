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
import { tokenSnapshot, estimatedCostUsd } from './llm.js';
import type { Page } from './models.js';

/* ---------------- 工具 ---------------- */

function openStore(): SqliteStore {
  const store = new SqliteStore();
  store.init();
  return store;
}

/** 抓单个 URL（fallback/all/none 统一逻辑）。返回 page + 可选截图。 */
async function fetchOne(
  url: string,
  shotMode: 'fallback' | 'all' | 'none',
  waitMs: number,
): Promise<{ page: Page; screenshot: Buffer | null }> {
  const takeShot = shotMode !== 'none';
  if (url.toLowerCase().endsWith('.pdf')) return { page: await fetchPage(url), screenshot: null };
  if (shotMode === 'all') return renderPage(url, { screenshot: takeShot, waitMs });
  const p = await fetchPage(url);
  if (p.status !== 'ok') return { page: p, screenshot: null }; // 连不上/超时/4xx → 不再 render，直接 skip
  // fallback/none: 静态正文足够就不渲染（快）
  if ((p.text?.length ?? 0) >= 200) return { page: p, screenshot: null };
  // 静态不够(JS 渲染页) → Playwright 渲染拿正文（none 也渲染，只是不截图）
  return renderPage(url, { screenshot: takeShot, waitMs });
}

/* ---------------- search: 关键词 txt → 检索 → 抓取 → 落盘 ---------------- */

async function runSearch(
  input: string,
  opts: { maxPages?: number; shots?: 'fallback' | 'all' | 'none'; dir?: string; resume?: string },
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
    // 续跑：读已有 urls.txt，不重新检索（省 Serper credits）
    const urlsFile = path.join(outDir, 'urls.txt');
    if (!fs.existsSync(urlsFile)) {
      console.error(pc.red(`续跑失败: 找不到 ${urlsFile}`));
      process.exit(1);
    }
    seedUrls = fs
      .readFileSync(urlsFile, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => {
        const [, url, ...title] = l.split('\t');
        return { url, normalizedUrl: normalizeUrl(url), domain: domainOf(url), title: title.join('\t') || '', snippet: '', score: 0 };
      });
    console.log(pc.bold(`\n=== search --resume (续跑) ===`));
    console.log(`从 ${urlsFile} 读 ${seedUrls.length} 网址\n`);
  } else {
    // 正常：关键词 → 检索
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
    console.log(pc.bold(`\n=== search (关键词 → 检索 → 抓取 → 落盘) ===`));
    console.log(`输入关键词: ${absIn} (${keywords.length} 条)`);
    console.log(`检索中(并发 Serper)…\n`);
    seedUrls = await retrieveAndRank(keywords, keywords.join(' '));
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

  // 去重 + 抓取
  const shotMode = opts.shots ?? 'fallback';
  const maxPages = opts.maxPages ?? seedUrls.length; // 默认抓全部搜到的
  const store = openStore();

  const allTargets = seedUrls.slice(0, maxPages).map((s) => s.url);
  // 去重：跳过 DB 已抓(status=ok 且 TTL 内)，不重复爬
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
  if (!toFetch.length) {
    console.log(pc.green('全部已抓，无需再爬。'));
    store.close();
    audit.endRun({ keywords: kwCount, seeds: seedUrls.length, cached, dir: outDir });
    return;
  }

  const modeDesc =
    shotMode === 'all' ? '全量 Playwright' : shotMode === 'none' ? '静态优先, JS页渲染不截图' : '静态优先, JS页渲染+截图';
  console.log(`抓取 ${toFetch.length} 个网址(截图=${shotMode}: ${modeDesc}) …`);
  const pLimit = (await import('p-limit')).default;
  const renderLim = pLimit(settings.CONCURRENCY);
  let done = 0;
  let rendered: Array<{ page: Page; screenshot: Buffer | null }>;
  try {
    rendered = await Promise.all(
      toFetch.map((u) =>
        renderLim(async () => {
          const r = await fetchOne(u, shotMode, settings.RENDER_WAIT_MS);
          done++;
          console.log(`  [${done}/${toFetch.length}] ${r.page.status === 'ok' ? pc.green('✓') : pc.red('✗')} ${u}`);
          return r;
        }),
      ),
    );
  } finally {
    await closeBrowser(); // 渲染完或异常都关浏览器，避免 Chromium 泄漏
  }

  // 落盘 + DB
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(textDir, { recursive: true });
  fs.mkdirSync(shotDir, { recursive: true });
  let okCount = 0;
  let skipCount = 0;
  let shotCount = 0;
  const fetchedLines: string[] = [];
  const skippedLines: string[] = [];
  for (const { page: p, screenshot } of rendered) {
    const nu = normalizeUrl(p.url);
    const domain = domainOf(p.url);
    const { rawHtmlPath, textPath, shotPath } = savePageArtifacts(p, nu, rawDir, textDir, shotDir, screenshot);
    if (shotPath) shotCount++;
    const htmlRel = rawHtmlPath ? path.relative(process.cwd(), rawHtmlPath) : undefined;
    store.upsertPage(p, nu, domain, htmlRel);
    if (p.outboundLinks.length) store.insertLinks(store.hashOf(nu), p.outboundLinks);
    audit.logFetch({ url: p.url, status: p.status, httpStatus: p.httpStatus, reason: p.skipReason, links: p.outboundLinks.length });
    if (p.status === 'ok') {
      okCount++;
      if (domain) store.bumpDomain(domain, { pages: 1, links: p.outboundLinks.length });
      fetchedLines.push(
        [p.httpStatus ?? '-', (p.text?.length ?? 0), rawHtmlPath ? path.basename(rawHtmlPath) : '-', path.basename(textPath), shotPath ? path.basename(shotPath) : '-', p.url].join('\t'),
      );
    } else {
      skipCount++;
      skippedLines.push(`${p.skipReason ?? '(unknown)'}\t${p.url}`);
    }
  }
  store.close();

  fs.writeFileSync(path.join(outDir, 'fetched.txt'),
    '# http_status\ttext_chars\traw_html\ttext_file\tshot\turl\n' + fetchedLines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'skipped.txt'),
    '# reason\turl\n' + skippedLines.join('\n') + '\n', 'utf8');

  console.log(pc.bold(`\n--- search 结果 ---`));
  console.log(`网址: ${seedUrls.length} | 抓取: ok=${okCount} skipped=${skipCount} / ${rendered.length}${cached ? ` (跳过已抓 ${cached})` : ''} | 截图 ${shotCount}`);
  console.log(pc.bold(`产物目录: ${outDir}`));
  const tok = tokenSnapshot();
  const cost = estimatedCostUsd();
  console.log(pc.gray(`pro in/out: ${tok.proIn}/${tok.proOut} | $${cost.pro.toFixed(4)} | ${((Date.now() - started) / 1000).toFixed(1)}s`));
  if (skipCount > 0) {
    console.log(pc.gray(`中断后续跑: npm run dev -- search ${input} --resume ${outDir}`));
  }
  audit.endRun({ keywords: kwCount, seeds: seedUrls.length, pages: rendered.length, ok: okCount, skipped: skipCount, shots: shotCount, cached, dir: outDir, tokens: tok, cost });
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
    .description('关键词 txt → Serper 检索 → 抓取渲染 → 落盘。自动去重(跳过已抓页)；--resume 续跑')
    .option('--max-pages <n>', '最多抓取页数(默认抓全部搜到的)')
    .option('--shots <mode>', '截图模式: fallback(默认) | all | none', 'fallback')
    .option('--dir <path>', '产物目录(默认 data/search/<ts>__<slug>)')
    .option('--resume <dir>', '续跑: 从已有产物目录的 urls.txt 继续抓未完成的')
    .action(
      async (input: string, opts: { maxPages?: string; shots: string; dir?: string; resume?: string }) => {
        await runSearch(input, {
          maxPages: opts.maxPages ? Number(opts.maxPages) : undefined,
          shots: opts.shots as 'fallback' | 'all' | 'none',
          dir: opts.dir,
          resume: opts.resume,
        });
      },
    );

  program
    .command('expand <input>')
    .description('需求提示词 txt → Claude Code agent + DeepSeek v4-pro 自主扩展关键词 → 写 <input>.expanded.txt')
    .option('-o, --output <path>', '输出文件路径(默认 <input>.expanded.txt)')
    .option('--max-turns <n>', `agent 最大轮数(默认 ${settings.AGENT_MAX_TURNS}, .env AGENT_MAX_TURNS 可改)`)
    .option('--no-web-search', '禁用 WebSearch(省费用)')
    .action(
      async (input: string, opts: { output?: string; maxTurns?: string; webSearch?: boolean }) => {
        await runExpand(input, {
          output: opts.output,
          maxTurns: opts.maxTurns ? Number(opts.maxTurns) : undefined,
          webSearch: opts.webSearch,
        });
      },
    );

  program.parse();
}

main().catch((e) => {
  console.error(pc.red(`致命错误: ${e.stack ?? e}`));
  process.exit(1);
});
