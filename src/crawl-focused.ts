import Database from 'better-sqlite3';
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
import { llmClassifier, type Classifier } from './crawl/classifier.js';
import { RobotsGate } from './crawl/robots.js';
import { LabelRepository } from './classification/label-repository.js';
import { isLabelProvider, type LabelProvider } from './llm.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { reexecWithProxychainsIfNeeded } from './proxychains.js';
import { readUrlsFile } from './url-input.js';
import { isMainModule } from './main-module.js';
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
  outDir: string;
}

export interface FocusCrawlMetrics {
  fetched: number;
  ok: number;
  keep: number;
  asset: number;
  discovery: number;
  enqueued: number;
  blocked: number;
  skipped: number;
  harvestRate: number;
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
  label: PageLabel,
  links: Array<{ url: string; anchor: string }>,
  frontier: FrontierStore,
  store: SqliteStore,
  scorer: SemanticScorer | null,
): Promise<ExpandCandidate[]> {
  const depth = row.depth + 1;
  if (depth > F.MAX_DEPTH) return [];

  const keep = label.is_asset || label.is_discovery;
  const expandable = keep && (label.is_discovery || (label.role != null && EXPAND_ROLES.has(label.role)));
  let childTunnel: number;
  let tunnelDecay: number;
  if (expandable) {
    childTunnel = 0;
    tunnelDecay = 1;
  } else if (row.tunnel_hops < F.MAX_TUNNEL_HOPS) {
    childTunnel = row.tunnel_hops + 1;
    tunnelDecay = F.INHERIT_DECAY;
  } else {
    return [];
  }

  const parent: ParentSignal = {
    classified: true,
    isAsset: label.is_asset,
    isDiscovery: label.is_discovery,
    role: label.role,
  };

  // 去重 + 过滤黑名单/已抓/已在队，避免无谓打分。
  const seen = new Set<string>();
  const candidates: Array<{ url: string; normalizedUrl: string; domain: string }> = [];
  for (const l of links) {
    const nu = normalizeUrl(l.url);
    const hash = urlHash(nu);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const dom = domainOf(l.url);
    if (!dom || isBlacklisted(dom)) continue;
    if (store.statusOf(hash) === 'ok' || frontier.has(nu)) continue;
    candidates.push({ url: l.url, normalizedUrl: nu, domain: dom });
  }
  if (!candidates.length) return [];

  const anchorsByUrl = new Map(links.map((l) => [normalizeUrl(l.url), l.anchor] as const));
  const semantics = scorer
    ? await scorer.relevanceBatch(candidates.map((c) => `${anchorsByUrl.get(c.normalizedUrl) ?? ''} ${c.url}`))
    : candidates.map(() => undefined);

  const out: ExpandCandidate[] = [];
  candidates.forEach((c, i) => {
    const r = scoreCandidate(
      { url: c.url, anchor: anchorsByUrl.get(c.normalizedUrl) ?? '' },
      parent,
      { depth, siteDoneCount: frontier.doneCountForDomain(c.domain), semantic: semantics[i] },
    );
    const priority = r.priority * tunnelDecay;
    if (priority < F.ENQUEUE_THRESHOLD) return;
    out.push({
      url: c.url,
      normalizedUrl: c.normalizedUrl,
      domain: c.domain,
      priority,
      tunnelHops: childTunnel,
      scores: { parent: r.parentValue, semantic: r.semantic, url: r.urlPrior, tunnel: childTunnel },
    });
  });
  return out;
}

async function processRow(
  row: FrontierRow,
  store: SqliteStore,
  frontier: FrontierStore,
  labels: LabelRepository,
  classifier: Classifier | null,
  scorer: SemanticScorer | null,
  robots: RobotsGate | null,
  dirs: { raw: string; text: string },
  metrics: FocusCrawlMetrics,
): Promise<void> {
  const nu = normalizeUrl(row.url);
  const hash = urlHash(nu);
  const domain = row.domain ?? domainOf(row.url);

  // 同域饱和：超过单域上限直接跳过（种子 depth=0 豁免，保证起点能抓）。
  if (domain && row.depth > 0 && frontier.doneCountForDomain(domain) >= F.PER_DOMAIN_CAP) {
    frontier.mark(hash, 'skipped');
    metrics.skipped++;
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
    const p = await fetchPage(row.url);
    metrics.fetched++;
    const { rawHtmlPath } = savePageArtifacts(p, nu, dirs.raw, dirs.text);
    const htmlRel = rawHtmlPath ? relative(process.cwd(), rawHtmlPath) : undefined;
    store.upsertPage(p, nu, domain, htmlRel);
    if (p.outboundLinks.length) store.insertLinks(hash, p.outboundLinks);
    if (p.status !== 'ok') {
      frontier.mark(hash, 'done');
      return;
    }
    metrics.ok++;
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
        { url_hash: hash, url: row.url, domain, title, text },
        classifier.provider,
        classifier.model,
        label,
        JSON.stringify(label),
      );
    }
  }
  frontier.mark(hash, 'done');
  if (!label) return;

  if (label.is_asset) metrics.asset++;
  if (label.is_discovery) metrics.discovery++;
  if (label.is_asset || label.is_discovery) metrics.keep++;

  const cands = await expandCandidates(row, label, links, frontier, store, scorer);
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

export async function runFocusCrawl(args: FocusCrawlArgs): Promise<FocusCrawlMetrics> {
  const fsMod = await import('node:fs');
  const seedUrls = readUrlsFile(args.seeds, fsMod);
  if (!seedUrls.length) throw new ArgError(`种子文件没有有效 URL: ${args.seeds}`);

  const dirs = { raw: `${args.outDir}/raw`, text: `${args.outDir}/text` };
  mkdirSync(dirs.raw, { recursive: true });
  mkdirSync(dirs.text, { recursive: true });

  const db = new Database(args.db);
  db.pragma('busy_timeout = 5000');
  const store = new SqliteStore(db);
  store.init();
  const frontier = new FrontierStore(db);
  const labels = new LabelRepository(db);
  const classifier = args.classify ? llmClassifier(args.provider) : null;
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

  const metrics: FocusCrawlMetrics = { fetched: 0, ok: 0, keep: 0, asset: 0, discovery: 0, enqueued: 0, blocked: 0, skipped: 0, harvestRate: 0 };
  console.log(pc.bold(`\n=== focus-crawl ===`));
  console.log(`种子 ${seedUrls.length} | 分类 ${classifier ? classifier.model : '关闭'} | 语义 ${scorer?.ready() ? 'BGE-M3' : '词面'} | robots ${robots ? '开' : '关'} | 上限 ${args.maxPages} 页`);

  const pLimit = (await import('p-limit')).default;
  const lim = pLimit(settings.CONCURRENCY);
  let processed = 0;
  while (processed < args.maxPages) {
    const batch = frontier.dequeue(Math.min(args.batch, args.maxPages - processed));
    if (!batch.length) break;
    await Promise.all(
      batch.map((row) =>
        lim(async () => {
          try {
            await processRow(row, store, frontier, labels, classifier, scorer, robots, dirs, metrics);
          } catch (e) {
            frontier.mark(row.url_hash, 'done');
            console.error(pc.red(`  ✗ ${row.url}: ${(e as Error).message}`));
          }
        }),
      ),
    );
    processed += batch.length;
    const s = frontier.stats();
    console.log(pc.dim(`  已处理 ${processed} | keep ${metrics.keep} | 新入队 ${metrics.enqueued} | frontier 剩 ${s.queued}`));
  }

  metrics.harvestRate = metrics.fetched ? metrics.keep / metrics.fetched : 0;
  const s = frontier.stats();
  console.log(pc.bold(`\n--- focus-crawl 结果 ---`));
  console.log(`抓取 ${metrics.fetched} (ok ${metrics.ok}) | keep ${metrics.keep} (资产 ${metrics.asset} / 发现 ${metrics.discovery}) | 新入队 ${metrics.enqueued}`);
  console.log(`harvest rate ${(metrics.harvestRate * 100).toFixed(1)}% | robots 拦 ${metrics.blocked} | 域饱和跳过 ${metrics.skipped} | frontier done ${s.done} / queued ${s.queued}`);
  store.close();
  return metrics;
}

export function parseFocusCrawlArgs(argv: string[]): FocusCrawlArgs {
  const a: FocusCrawlArgs = {
    seeds: 'data/urls.txt',
    db: settings.DB_PATH,
    maxPages: 100,
    batch: 20,
    provider: 'glm-5.2',
    semantic: true,
    classify: true,
    robots: true,
    outDir: 'data/focus',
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
      if (!isLabelProvider(v)) throw new ArgError(`--provider 必须是 glm-5.2 或 deepseek-pro，收到: ${v}`);
      a.provider = v;
    } else if (t === '--no-semantic') a.semantic = false;
    else if (t === '--no-classify') a.classify = false;
    else if (t === '--no-robots') a.robots = false;
  }
  if (a.maxPages < 1) throw new ArgError('--max-pages 必须大于 0');
  if (a.batch < 1) throw new ArgError('--batch 必须大于 0');
  return a;
}

async function main(): Promise<void> {
  reexecWithProxychainsIfNeeded();
  const args = parseFocusCrawlArgs(process.argv.slice(2));
  await runFocusCrawl(args);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
