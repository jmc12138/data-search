import Database from 'better-sqlite3';
import pLimit, { type LimitFunction } from 'p-limit';
import pc from 'picocolors';
import { mkdirSync } from 'node:fs';
import { relative } from 'node:path';
import { settings } from './config.js';
import { normalizeUrl, domainOf, urlHash } from './normalize.js';
import { fetchPage } from './fetcher/index.js';
import { savePageArtifacts } from './storage/files.js';
import { SqliteStore } from './storage/sqlite-store.js';
import { FrontierStore, type FrontierRow } from './frontier/frontier-store.js';
import { scoreCandidate, type ParentSignal } from './frontier/scorer.js';
import { makeSemanticScorer, type SemanticScorer } from './frontier/semantic.js';
import { makeClassifier, type Classifier } from './crawl/classifier.js';
import { RobotsGate } from './crawl/robots.js';
import { LabelRepository } from './classification/label-repository.js';
import { isLabelProvider, type LabelProvider } from './llm.js';
import { ArgError, parseNonNegInt, parsePositiveFloat, parseRequiredString } from './args.js';
import { BudgetLedger } from './llm/budget.js';
import { reexecWithProxychainsIfNeeded } from './proxychains.js';
import { readUrlsFile } from './url-input.js';
import { isMainModule } from './main-module.js';
import { sleep } from './worker-loop.js';
import {
  newMetrics,
  recordFetch,
  harvestRate,
  formatMetrics,
  compareMetrics,
  type CrawlMetrics,
  type CrawlMode,
} from './crawl/metrics.js';
import { MetricsStore } from './crawl/metrics-store.js';
import type { PageLabel } from './taxonomy.js';

const F = settings.FRONTIER;
/** 只有发现型/枢纽型的 keep 页才值得展开外链（防跑题）。 */
const EXPAND_ROLES = new Set(['directory', 'forum', 'documentation', 'org_gov']);

export interface FocusCrawlArgs {
  seeds: string;
  db: string;
  maxPages: number;
  batch: number;
  provider: LabelProvider;
  semantic: boolean;
  classify: boolean;
  robots: boolean;
  mode: CrawlMode;
  outDir: string;
  /** DeepSeek 预算上限（USD，同 db 跨轮次累计）；0=不限。 */
  budgetUsd: number;
  /**
   * 常驻模式钩子（并行 pipeline 用）：frontier 暂空时若返回 true（下游还有待办，
   * 会回灌 frontier）则等待而非收工；不提供则队空即收工（原行为）。
   * 好处：BGE-M3 / 分类器只加载一次，免去分段重载的固定开销。
   */
  moreWork?: () => boolean;
}

function isBlacklisted(domain: string): boolean {
  return settings.BLACKLIST_DOMAINS.some((b) => domain === b || domain.endsWith('.' + b));
}

export interface ExpandCandidate {
  url: string;
  normalizedUrl: string;
  domain: string;
  priority: number;
  tunnelHops: number;
  scores: Record<string, number>;
}

/**
 * 决定某页是否展开外链并打分。
 * - keep 且是发现/枢纽角色 → 正常展开，子链 tunnelHops 归零；
 * - 否则走 tunneling：仅当 row.tunnel_hops < MAX_TUNNEL_HOPS 才穿隧展开，子链 tunnelHops+1，
 *   优先级额外衰减（INHERIT_DECAY），从而只在没有更优候选时才被探索。
 */
export async function expandCandidates(
  row: FrontierRow,
  label: PageLabel | null,
  links: Array<{ url: string; anchor: string }>,
  frontier: FrontierStore,
  store: SqliteStore,
  scorer: SemanticScorer | null,
  mode: CrawlMode = 'focused',
): Promise<ExpandCandidate[]> {
  const depth = row.depth + 1;
  if (depth > F.MAX_DEPTH) return [];

  // BFS 基线：任何 ok 页都无差别展开全部外链（不打分、不 tunneling），仅保留去重/黑名单/深度上限。
  const bfs = mode === 'bfs';
  let childTunnel = 0;
  let tunnelDecay = 1;
  if (!bfs) {
    if (!label) return [];
    const keep = label.is_asset || label.is_discovery;
    const expandable = keep && (label.is_discovery || (label.role != null && EXPAND_ROLES.has(label.role)));
    if (expandable) {
      childTunnel = 0;
      tunnelDecay = 1;
    } else if (row.tunnel_hops < F.MAX_TUNNEL_HOPS) {
      childTunnel = row.tunnel_hops + 1;
      tunnelDecay = F.INHERIT_DECAY;
    } else {
      return [];
    }
  }

  const parent: ParentSignal = label
    ? { classified: true, isAsset: label.is_asset, isDiscovery: label.is_discovery, role: label.role }
    : { classified: false };

  // 去重 + 过滤黑名单，避免无谓打分。顺带在同一遍里建 anchor 映射（每链只归一化一次）。
  const seen = new Set<string>();
  const anchorsByUrl = new Map<string, string>();
  const prelim: Array<{ url: string; normalizedUrl: string; domain: string; hash: string }> = [];
  for (const l of links) {
    const nu = normalizeUrl(l.url);
    anchorsByUrl.set(nu, l.anchor); // 与原实现一致：同一 URL 多次出现取最后一个锚文本
    const hash = urlHash(nu);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const dom = domainOf(l.url);
    if (!dom || isBlacklisted(dom)) continue;
    prelim.push({ url: l.url, normalizedUrl: nu, domain: dom, hash });
  }
  if (!prelim.length) return [];
  // 已抓/已在队的过滤用批量 IN 查询（百链页从几百次点查降到两次）。
  const hashes = prelim.map((c) => c.hash);
  const pageStatus = store.statusesOf(hashes);
  const inFrontier = frontier.knownHashes(hashes);
  const candidates = prelim.filter((c) => pageStatus.get(c.hash) !== 'ok' && !inFrontier.has(c.hash));
  if (!candidates.length) return [];
  const semantics = !bfs && scorer
    ? await scorer.relevanceBatch(candidates.map((c) => `${anchorsByUrl.get(c.normalizedUrl) ?? ''} ${c.url}`))
    : candidates.map(() => undefined);

  const out: ExpandCandidate[] = [];
  // 同域出链很常见，域内计数在一次展开内缓存，避免每条链都查库。
  const doneCounts = new Map<string, number>();
  const doneCountOf = (domain: string): number => {
    let n = doneCounts.get(domain);
    if (n === undefined) {
      n = frontier.doneCountForDomain(domain);
      doneCounts.set(domain, n);
    }
    return n;
  };
  // 同域 frontier 总量硬上限（入队侧拦截，防单域发散）；本次展开内新增的也计入。
  const queueTotals = new Map<string, number>();
  const queueTotalOf = (domain: string): number => {
    let n = queueTotals.get(domain);
    if (n === undefined) {
      n = frontier.countForDomain(domain);
      queueTotals.set(domain, n);
    }
    return n;
  };
  // 深度感知入队阈值：每多一跳抬一档，防深层低相关链仅靠父页价值项过线。
  const enqueueThreshold = F.ENQUEUE_THRESHOLD + F.ENQUEUE_THRESHOLD_STEP * Math.max(0, depth - 1);
  candidates.forEach((c, i) => {
    if (bfs) {
      // 均匀优先级；BFS 用 FIFO 出队，优先级值不参与排序。
      out.push({ url: c.url, normalizedUrl: c.normalizedUrl, domain: c.domain, priority: 0.5, tunnelHops: 0, scores: {} });
      return;
    }
    if (F.PER_DOMAIN_QUEUE_CAP > 0 && queueTotalOf(c.domain) >= F.PER_DOMAIN_QUEUE_CAP) return;
    const r = scoreCandidate(
      { url: c.url, anchor: anchorsByUrl.get(c.normalizedUrl) ?? '' },
      parent,
      { depth, siteDoneCount: doneCountOf(c.domain), semantic: semantics[i] },
    );
    // 相关度门槛：本身不相关（语义/词面双标尺）且非枢纽域的候选不入队，
    // 防目录页子链仅靠父页价值项（α·1.0=0.45）就把 google 等噪声域顶过阈值。
    const minRel = semantics[i] !== undefined ? F.MIN_SEMANTIC_RELEVANCE : F.MIN_LEXICAL_RELEVANCE;
    if (r.semantic < minRel && r.urlPrior < 0.5) return;
    const priority = r.priority * tunnelDecay;
    if (priority < enqueueThreshold) return;
    out.push({
      url: c.url,
      normalizedUrl: c.normalizedUrl,
      domain: c.domain,
      priority,
      tunnelHops: childTunnel,
      scores: { parent: r.parentValue, semantic: r.semantic, url: r.urlPrior, tunnel: childTunnel },
    });
    queueTotals.set(c.domain, queueTotalOf(c.domain) + 1);
  });
  return out;
}

/** 域闸 limiter 表容量上限：超过后驱逐空闲（无在飞/排队）的 limiter，长爬不致无界增长。 */
export const DOMAIN_GATE_MAX = 2048;

/** 给 Promise 套墙钟硬超时；超时抛错（调用方 catch 后标 skipped，释放 worker）。 */
export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 每域并发闸门：同一域同时最多 n 个请求，避免全局并发集中打一个站触发 429/封禁。 */
export function makeDomainGate(perDomain: number): <T>(domain: string | null, task: () => Promise<T>) => Promise<T> {
  const limiters = new Map<string, LimitFunction>();
  return (domain, task) => {
    if (!domain || perDomain <= 0) return task();
    let lim = limiters.get(domain);
    if (!lim) {
      if (limiters.size >= DOMAIN_GATE_MAX) {
        for (const [d, l] of limiters) {
          if (l.activeCount === 0 && l.pendingCount === 0) limiters.delete(d);
          if (limiters.size < DOMAIN_GATE_MAX) break;
        }
      }
      lim = pLimit(perDomain);
      limiters.set(domain, lim);
    }
    return lim(task);
  };
}

type DomainGate = ReturnType<typeof makeDomainGate>;

async function processRow(
  row: FrontierRow,
  store: SqliteStore,
  frontier: FrontierStore,
  labels: LabelRepository,
  classifier: Classifier | null,
  scorer: SemanticScorer | null,
  robots: RobotsGate | null,
  dirs: { raw: string; text: string },
  metrics: CrawlMetrics,
  domainGate: DomainGate,
): Promise<void> {
  const nu = normalizeUrl(row.url);
  const hash = urlHash(nu);
  const domain = row.domain ?? domainOf(row.url);

  // 同域饱和：超过单域上限直接跳过（种子 depth=0 豁免，保证起点能抓）。
  if (domain && row.depth > 0 && frontier.doneCountForDomain(domain) >= F.PER_DOMAIN_CAP) {
    frontier.mark(hash, 'skipped');
    metrics.saturationSkipped++;
    return;
  }

  // robots 门禁。
  if (robots && !(await robots.allowed(row.url))) {
    frontier.mark(hash, 'blocked');
    metrics.blocked++;
    return;
  }

  // 抓取（或复用 TTL 内已抓页）。
  let title: string | null;
  let text: string | null;
  let links: Array<{ url: string; anchor: string }>;
  if (store.hasFreshPage(hash, settings.PAGE_TTL_HOURS)) {
    const page = store.getPage(hash);
    title = page?.title ?? null;
    text = page?.text ?? null;
    links = store.outLinks(hash);
  } else {
    // 抓取阶段独立硬超时：在域闸内计时（排队等待不占额度），卡死的 DNS/TLS 20s 快速失败
    // 而不是烧满整页 120s；即便底层 fetch 挂死，闸门槽位也随超时释放。
    const p = await domainGate(domain, () =>
      withTimeout(fetchPage(row.url), settings.FOCUS_FETCH_TIMEOUT_MS, `fetch ${row.url}`),
    );
    const { rawHtmlPath } = await savePageArtifacts(p, nu, dirs.raw, dirs.text);
    p.rawHtml = undefined; // 落盘后尽早释放大 HTML 字符串
    const htmlRel = rawHtmlPath ? relative(process.cwd(), rawHtmlPath) : undefined;
    store.upsertPage(p, nu, domain, htmlRel);
    if (p.outboundLinks.length) store.insertLinks(hash, p.outboundLinks);
    if (p.status !== 'ok') {
      recordFetch(metrics, { depth: row.depth, source: row.source, ok: false, keep: false, asset: false, discovery: false });
      frontier.mark(hash, 'done');
      return;
    }
    title = p.title;
    text = p.text;
    links = p.outboundLinks.map((l) => ({ url: l.url, anchor: l.anchor }));
  }

  // 分类：优先复用已有标签，否则调分类器。
  let label: PageLabel | null = null;
  if (classifier) {
    label = await classifier.classify({ domain, title, text }, { count: links.length, anchors: links.map((l) => l.anchor).filter(Boolean).slice(0, 12) });
    if (label) {
      labels.saveLabel(
        { url_hash: hash, url: row.url, domain, title, text_len: (text ?? '').trim().length },
        classifier.provider,
        classifier.model,
        label,
        JSON.stringify(label),
      );
    }
  }
  const keep = !!label && (label.is_asset || label.is_discovery);
  recordFetch(metrics, {
    depth: row.depth,
    source: row.source,
    ok: true,
    keep,
    asset: !!label?.is_asset,
    discovery: !!label?.is_discovery,
  });
  frontier.mark(hash, 'done');

  const cands = await expandCandidates(row, label, links, frontier, store, scorer, metrics.mode);
  if (cands.length) {
    metrics.enqueued += frontier.enqueue(
      cands.map((c) => ({
        url: c.url,
        normalizedUrl: c.normalizedUrl,
        domain: c.domain,
        priority: c.priority,
        depth: row.depth + 1,
        tunnelHops: c.tunnelHops,
        source: 'outlink' as const,
        parentHash: hash,
        scores: c.scores,
      })),
    );
  }
}

export async function runFocusCrawl(args: FocusCrawlArgs): Promise<CrawlMetrics> {
  const fsMod = await import('node:fs');
  const seedUrls = readUrlsFile(args.seeds, fsMod);
  if (!seedUrls.length) throw new ArgError(`种子文件没有有效 URL: ${args.seeds}`);

  const dirs = { raw: `${args.outDir}/raw`, text: `${args.outDir}/text` };
  mkdirSync(dirs.raw, { recursive: true });
  mkdirSync(dirs.text, { recursive: true });

  const startedAt = new Date().toISOString();
  const db = new Database(args.db);
  db.pragma('busy_timeout = 5000');
  const store = new SqliteStore(db);
  store.init();
  const frontier = new FrontierStore(db);
  // 上一轮异常退出可能留下永久 fetching 的孤儿行，启动时重置回 queued 续跑。
  const stale = frontier.resetStaleFetching();
  if (stale > 0) console.log(pc.yellow(`  ↻ 重置上轮遗留的 ${stale} 条 fetching 行回 queued`));
  // 不管有没有预算上限都装账本：花费/Serper 次数始终落库（<=0 仅表示不限额）。
  const ledger = new BudgetLedger(db, args.budgetUsd);
  ledger.install();
  const labels = new LabelRepository(db);
  const metricsStore = new MetricsStore(db);
  const classifier = args.classify ? makeClassifier(args.provider) : null;
  const scorer = args.semantic ? await makeSemanticScorer() : null;
  const robots = args.robots ? new RobotsGate() : null;

  // 种子入队（depth=0，最高优先级）。
  frontier.enqueue(
    seedUrls.map((url) => ({
      url,
      normalizedUrl: normalizeUrl(url),
      domain: domainOf(url),
      priority: 1,
      depth: 0,
      source: 'seed' as const,
    })),
  );

  const metrics = newMetrics(args.mode);
  const order = args.mode === 'bfs' ? 'fifo' : 'priority';
  console.log(pc.bold(`\n=== focus-crawl (${args.mode}) ===`));
  console.log(`种子 ${seedUrls.length} | 分类 ${classifier ? classifier.model : '关闭'} | 语义 ${scorer?.ready() ? 'BGE-M3' : '词面'} | robots ${robots ? '开' : '关'} | 上限 ${args.maxPages} 页${ledger ? ` | ${ledger.describe()}` : ''}`);

  const domainGate = makeDomainGate(F.PER_DOMAIN_CONCURRENCY);
  // 连续流水线：N 个 worker 各自从 frontier 取活，慢页只占一个槽位，不再整批等最慢一页。
  // 不变式：refill 时 buffer 为空且 want 受配额限制 → claimed + buffer.length ≤ maxPages，
  // 因此到顶时 buffer 必空，不会有行被置成 fetching 后无人处理。
  const buffer: FrontierRow[] = [];
  let claimed = 0;
  let processed = 0;
  let inflight = 0;
  const logProgress = (): void => {
    const s = frontier.stats();
    console.log(pc.dim(`  已处理 ${processed} | keep ${metrics.keep} (harvest ${(harvestRate(metrics) * 100).toFixed(1)}%) | 新入队 ${metrics.enqueued} | frontier 剩 ${s.queued}`));
  };
  let budgetStopLogged = false;
  const workerLoop = async (): Promise<void> => {
    for (;;) {
      if (claimed >= args.maxPages) return;
      if (ledger?.exceeded()) {
        if (!budgetStopLogged) {
          budgetStopLogged = true;
          console.log(pc.yellow(`  ⏹ 预算已花完（${ledger.describe()}），优雅收尾；同 db 续跑会接着累计`));
        }
        return;
      }
      if (!buffer.length) {
        buffer.push(...frontier.dequeue(Math.min(args.batch, args.maxPages - claimed), order));
        if (!buffer.length) {
          if (inflight === 0) {
            // 队空且无在飞页：常驻模式下若下游还有待办（会回灌 frontier）则等待，否则收工。
            if (!args.moreWork?.()) return;
            await sleep(2000);
            continue;
          }
          await sleep(200);
          continue;
        }
      }
      const row = buffer.shift()!;
      claimed++;
      inflight++;
      try {
        // 单页全流程硬超时：卡死的页（DNS/TLS/域闸排队等）不会永久占住 worker，
        // 也保证 Promise.all(workers) 必然 resolve，收尾（saveRun 落库）必达。
        await withTimeout(
          processRow(row, store, frontier, labels, classifier, scorer, robots, dirs, metrics, domainGate),
          settings.FOCUS_ROW_TIMEOUT_MS,
          row.url,
        );
      } catch (e) {
        // 处理中抛异常/超时的页标 skipped（而非 done），计入错误计数器（与域饱和跳过分开）。
        frontier.mark(row.url_hash, 'skipped');
        metrics.errorSkipped++;
        console.error(pc.red(`  ✗ ${row.url}: ${(e as Error).message}`));
      } finally {
        inflight--;
      }
      processed++;
      if (processed % args.batch === 0 || processed >= args.maxPages) logProgress();
    }
  };
  // 停滞看门狗：即便个别 worker 意外挂死（不可取消的 native 调用等），也强制进入收尾，保证汇总与 crawl_runs 落库。
  let workersDone = false;
  const allWorkers = Promise.all(Array.from({ length: settings.CONCURRENCY }, () => workerLoop())).then(() => {
    workersDone = true;
  });
  const stallWatchdog = async (): Promise<void> => {
    let last = processed;
    let since = Date.now();
    while (!workersDone) {
      await sleep(1000);
      // 有进展、或处于常驻空转等待（无在飞页）都不算停滞，重置计时。
      if (processed !== last || inflight === 0) {
        last = processed;
        since = Date.now();
        continue;
      }
      if (Date.now() - since > settings.FOCUS_ROW_TIMEOUT_MS + 30_000) {
        console.error(pc.red(`  ⚠ 检测到 ${inflight} 个 worker 停滞超限，强制收尾（本轮指标仍会落库；卡死行下次启动会重置回 queued）`));
        return;
      }
    }
  };
  await Promise.race([allWorkers, stallWatchdog()]);
  if (processed % args.batch !== 0 && processed < args.maxPages) logProgress();

  const s = frontier.stats();
  console.log(pc.bold(`\n--- focus-crawl 结果 ---`));
  console.log(formatMetrics(metrics));
  console.log(pc.dim(`frontier done ${s.done} / queued ${s.queued}`));

  const note = `分类 ${classifier ? classifier.model : '关闭'} | 语义 ${scorer?.ready() ? 'BGE-M3' : '词面'} | robots ${robots ? '开' : '关'}`;
  const runId = metricsStore.saveRun(metrics, {
    startedAt,
    finishedAt: new Date().toISOString(),
    seeds: seedUrls.length,
    maxPages: args.maxPages,
    note,
  });
  console.log(pc.dim(`本轮指标已落库 crawl_runs（run_id ${runId}）；查看历史: npm run report -- --db ${args.db}`));
  if (ledger) console.log(pc.dim(ledger.describe()));

  ledger?.uninstall();
  store.close();
  return metrics;
}

/**
 * A/B 对照：先跑 focused 再跑 bfs（各自独立 DB），输出 harvest rate 对比。
 * 会跑两遍抓取+分类，成本翻倍，仅在需要评估时使用。
 */
export async function runCompare(args: FocusCrawlArgs): Promise<{ focused: CrawlMetrics; bfs: CrawlMetrics }> {
  const focused = await runFocusCrawl({ ...args, mode: 'focused', db: `${args.db}.focused`, outDir: `${args.outDir}/focused` });
  const bfs = await runFocusCrawl({ ...args, mode: 'bfs', db: `${args.db}.bfs`, outDir: `${args.outDir}/bfs` });
  console.log(pc.bold('\n' + compareMetrics(focused, bfs)));
  return { focused, bfs };
}

export function parseFocusCrawlArgs(argv: string[]): FocusCrawlArgs {
  const a: FocusCrawlArgs = {
    seeds: 'data/urls.txt',
    db: settings.DB_PATH,
    maxPages: 100,
    batch: 20,
    provider: 'qwen4b',
    semantic: true,
    classify: true,
    robots: true,
    mode: 'focused',
    outDir: 'data/focus',
    budgetUsd: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--seeds') a.seeds = parseRequiredString(argv[++i], '--seeds');
    else if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
    else if (t === '--max-pages') a.maxPages = parseNonNegInt(argv[++i], '--max-pages');
    else if (t === '--batch') a.batch = parseNonNegInt(argv[++i], '--batch');
    else if (t === '--out') a.outDir = parseRequiredString(argv[++i], '--out');
    else if (t === '--provider') {
      const v = parseRequiredString(argv[++i], '--provider');
      if (!isLabelProvider(v)) throw new ArgError(`--provider 必须是 glm-5.2、deepseek-pro 或 qwen4b，收到: ${v}`);
      a.provider = v;
    } else if (t === '--mode') {
      const v = parseRequiredString(argv[++i], '--mode');
      if (v !== 'focused' && v !== 'bfs') throw new ArgError(`--mode 必须是 focused 或 bfs，收到: ${v}`);
      a.mode = v;
    } else if (t === '--bfs') a.mode = 'bfs';
    else if (t === '--no-semantic') a.semantic = false;
    else if (t === '--no-classify') a.classify = false;
    else if (t === '--no-robots') a.robots = false;
    else if (t === '--budget') a.budgetUsd = parsePositiveFloat(argv[++i], '--budget');
  }
  if (a.maxPages < 1) throw new ArgError('--max-pages 必须大于 0');
  if (a.batch < 1) throw new ArgError('--batch 必须大于 0');
  return a;
}

async function main(): Promise<void> {
  reexecWithProxychainsIfNeeded();
  const rawArgv = process.argv.slice(2);
  const args = parseFocusCrawlArgs(rawArgv.filter((t) => t !== '--compare'));
  if (rawArgv.includes('--compare')) await runCompare(args);
  else await runFocusCrawl(args);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
