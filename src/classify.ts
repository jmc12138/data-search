import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import pc from 'picocolors';
import { settings } from './config.js';
import {
  isLabelProvider,
  labelModel,
  parseJsonLoose,
  addUsage,
  tokenSnapshot,
  estimatedCostUsd,
  type LabelModel,
  type LabelProvider,
} from './llm.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { applySchema } from './storage/schema.js';
import {
  ASSET_TYPES,
  DISCOVERY_TYPES,
  PAGE_ROLES,
  emptyPageLabel,
  normalizePageLabel,
  type PageLabel,
} from './taxonomy.js';

type DB = InstanceType<typeof Database>;

const LabelSchema = z.object({
  is_asset: z.boolean(),
  asset_type: z.enum(ASSET_TYPES).nullable().default(null),
  is_discovery: z.boolean(),
  discovery_type: z.enum(DISCOVERY_TYPES).nullable().default(null),
  role: z.enum(PAGE_ROLES).nullable().default(null),
  entity_name: z.string().nullable().default(null),
  confidence: z.number().min(0).max(1).default(0),
  evidence: z.string().default(''),
});

export const CLASSIFICATION_SYSTEM_PROMPT = `你是网页分类器。必须严格按 docs/网站分类.md 的新规范输出 JSON，不要 markdown，不要解释。

你要分别判断三个独立问题：
1. 页面本身是否是可记录资产 is_asset。
2. 页面是否可作为外链发现跳板 is_discovery。
3. 页面自身形态 role。

字段契约：
- is_asset: boolean。
- asset_type: 当 is_asset=true 时必须是 "instance" 或 "software"，否则必须为 null。
  - instance: 在线实例、在线平台、可直接访问的传感/无线电/监控/ADS-B/AIS/SatNOGS/WebSDR/KiwiSDR 等服务。
  - software: 可 clone、可安装、可部署的软件项目、代码仓库或软件主页。
  - 设备厂商介绍页、分销商、电商、文档、论文不因提到产品就自动算资产。
- is_discovery: boolean。
- discovery_type: 当 is_discovery=true 时必须是 "forum"、"directory" 或 "blog"，否则必须为 null。
  - forum: 论坛、社区、邮件列表、问答讨论。
  - directory: 目录、清单、聚合站、索引页、实例列表。
  - blog: 博客、新闻、评测、百科，且能提供继续发现外链或实体线索。
  - 纯教程、图库、电商、招聘、登录墙、空页不算发现。
- role: 页面形态，尽量标注；只能是：
  vendor_page, online_instance, code_repo, forum, directory, article, documentation, paper, shop, org_gov, other。
  空页/抓取失败无法判断时 role=null。
- entity_name: 仅 is_asset=true 时输出资产规范名，否则 null。
- confidence: 0~1。
- evidence: 一句话说明依据。

重要规则：
- is_asset 和 is_discovery 可以同时为 true。
- drop 不是输出字段，由 !is_asset && !is_discovery 派生。
- role 即使在 drop 页面也要尽量标注。
- 空页、抓取失败、JS 空壳、验证码、Cloudflare 检查页必须输出：
  {"is_asset":false,"asset_type":null,"is_discovery":false,"discovery_type":null,"role":null,"entity_name":null}
- 不要仅凭域名或标题脑补；必须依据正文和外链概况。
`;

interface LinkInfo {
  count: number;
  anchors: string[];
}

export function buildUserContent(domain: string, title: string, text: string, links?: LinkInfo): string {
  const body = (text || '').replace(/\s+/g, ' ').slice(0, 6000);
  const anchors = (links?.anchors ?? []).filter((a) => a && a.trim()).slice(0, 12);
  const linkLine = links
    ? `\n外链概况: 共 ${links.count} 条${anchors.length ? '，样例锚文本: ' + anchors.map((a) => a.replace(/\s+/g, ' ').slice(0, 40)).join(' | ') : '（无有效锚文本）'}`
    : '';
  return `域名: ${domain}\n标题: ${title || '(无)'}\n正文节选:\n${body || '(无正文)'}${linkLine}`;
}

function fewShot(): Array<{ role: 'user' | 'assistant'; content: string }> {
  return [
    {
      role: 'user',
      content: buildUserContent(
        'websdr.org',
        'WebSDR servers',
        'A list of currently active WebSDR servers around the world, with links to each receiver and location.',
        { count: 140, anchors: ['University of Twente WebSDR', 'KA7U WebSDR', 'More WebSDR servers'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: false,
        asset_type: null,
        is_discovery: true,
        discovery_type: 'directory',
        role: 'directory',
        entity_name: null,
        confidence: 0.95,
        evidence: '页面是在线 WebSDR 实例列表，可作为发现跳板',
      }),
    },
    {
      role: 'user',
      content: buildUserContent(
        'github.com',
        'openwebrx/openwebrx',
        'OpenWebRX is a multi-user SDR receiver software with web interface. Clone this repository and install the server.',
        { count: 20, anchors: ['install', 'releases', 'documentation'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: true,
        asset_type: 'software',
        is_discovery: false,
        discovery_type: null,
        role: 'code_repo',
        entity_name: 'OpenWebRX',
        confidence: 0.94,
        evidence: '可 clone/install 的 SDR 服务端软件项目',
      }),
    },
    {
      role: 'user',
      content: buildUserContent(
        'example.net',
        'KiwiSDR receiver',
        'This KiwiSDR is online. Listen to HF radio from grid locator AB12 with waterfall and frequency controls.',
        { count: 3, anchors: ['Open receiver', 'Map', 'Owner info'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: true,
        asset_type: 'instance',
        is_discovery: false,
        discovery_type: null,
        role: 'online_instance',
        entity_name: 'KiwiSDR receiver',
        confidence: 0.92,
        evidence: '页面本身是可访问的在线接收机实例',
      }),
    },
    {
      role: 'user',
      content: buildUserContent(
        'shop.example',
        'RTL-SDR dongle',
        'Buy RTL-SDR Blog V4 dongles. Add to cart. Shipping and returns.',
        { count: 5, anchors: ['cart', 'shipping', 'reviews'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: false,
        asset_type: null,
        is_discovery: false,
        discovery_type: null,
        role: 'shop',
        entity_name: null,
        confidence: 0.9,
        evidence: '电商商品页不记录为资产，也不是发现跳板',
      }),
    },
  ];
}

function stripFences(s: string): string {
  return s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
}

interface PageRow {
  url_hash: string;
  url: string;
  domain: string | null;
  title: string | null;
  text: string | null;
}

const MIN_BODY_CHARS = 80;

function bodyLen(text: string | null): number {
  return (text ?? '').replace(/\s+/g, ' ').trim().length;
}

interface Classified {
  label: PageLabel;
  rawJson: string;
}

export function normalizeModelLabelOutput(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  return record.role === 'blog' ? { ...record, role: 'article' } : record;
}

async function classifyOne(row: PageRow, lm: LabelModel, links?: LinkInfo): Promise<Classified | null> {
  const { text: raw, usage } = await lm.complete(
    CLASSIFICATION_SYSTEM_PROMPT,
    [...fewShot(), { role: 'user', content: buildUserContent(row.domain ?? '', row.title ?? '', row.text ?? '', links) }],
    lm.maxTokens,
  );
  addUsage('pro', usage);
  if (!raw.trim()) return null;
  const parsed = LabelSchema.safeParse(normalizeModelLabelOutput(parseJsonLoose(stripFences(raw))));
  if (!parsed.success) {
    console.error(pc.yellow(`  ⚠ ${row.domain} 解析失败: ${parsed.error.issues[0]?.message}`));
    return null;
  }
  return { label: normalizePageLabel(parsed.data), rawJson: raw };
}

interface Args {
  limit: number;
  redo: boolean;
  concurrency: number | null;
  glmConcurrency: number | null;
  deepseekConcurrency: number | null;
  dryRun: boolean;
  random: boolean;
  rollupOnly: boolean;
  model: 'both' | LabelProvider;
  db: string;
}

function parseModel(value: string): 'both' | LabelProvider {
  if (value === 'both') return 'both';
  if (isLabelProvider(value)) return value;
  throw new ArgError(`--model 必须是 both、glm-5.2 或 deepseek-pro，收到: ${value}`);
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    limit: 0,
    redo: false,
    concurrency: null,
    glmConcurrency: null,
    deepseekConcurrency: null,
    dryRun: false,
    random: false,
    rollupOnly: false,
    model: 'both',
    db: settings.DB_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--redo') a.redo = true;
    else if (t === '--concurrency') a.concurrency = parseNonNegInt(argv[++i], '--concurrency');
    else if (t === '--glm-concurrency') a.glmConcurrency = parseNonNegInt(argv[++i], '--glm-concurrency');
    else if (t === '--deepseek-concurrency') a.deepseekConcurrency = parseNonNegInt(argv[++i], '--deepseek-concurrency');
    else if (t === '--dry-run') a.dryRun = true;
    else if (t === '--random') a.random = true;
    else if (t === '--rollup-only') a.rollupOnly = true;
    else if (t === '--model') a.model = parseModel(parseRequiredString(argv[++i], '--model'));
    else if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
  }
  for (const [name, concurrency] of [
    ['--concurrency', a.concurrency],
    ['--glm-concurrency', a.glmConcurrency],
    ['--deepseek-concurrency', a.deepseekConcurrency],
  ] as const) {
    if (concurrency !== null && concurrency < 1) throw new ArgError(`${name} 必须大于 0`);
  }
  return a;
}

function providersFor(model: Args['model']): LabelProvider[] {
  return model === 'both' ? ['glm-5.2', 'deepseek-pro'] : [model];
}

export function providerConcurrency(
  provider: LabelProvider,
  args: Pick<Args, 'concurrency' | 'glmConcurrency' | 'deepseekConcurrency'>,
): number {
  if (provider === 'glm-5.2') {
    return args.glmConcurrency ?? args.concurrency ?? settings.LABEL_CONCURRENCY['glm-5.2'];
  }
  return args.deepseekConcurrency ?? args.concurrency ?? settings.LABEL_CONCURRENCY['deepseek-pro'];
}

interface PLRow {
  provider: string;
  domain: string | null;
  is_asset: number;
  asset_type: string | null;
  is_discovery: number;
  discovery_type: string | null;
  role: string | null;
  entity_name: string | null;
  confidence: number | null;
}

function rollup(db: DB, providers?: readonly LabelProvider[]): number {
  const filter = providers?.length
    ? `WHERE l.provider IN (${providers.map(() => '?').join(',')}) AND p.domain IS NOT NULL`
    : 'WHERE p.domain IS NOT NULL';
  const rows = db
    .prepare(
      `SELECT l.provider, p.domain, l.is_asset, l.asset_type, l.is_discovery, l.discovery_type,
              l.role, l.entity_name, l.confidence
       FROM page_labels l JOIN pages p ON p.url_hash = l.url_hash
       ${filter}`,
    )
    .all(...(providers ?? [])) as PLRow[];

  interface Agg {
    pages: number;
    isAsset: boolean;
    assetTypes: Set<string>;
    isDiscovery: boolean;
    discoveryTypes: Set<string>;
    roleTypes: Set<string>;
    entityNames: Set<string>;
    confSum: number;
    confN: number;
  }
  const byKey = new Map<string, Agg>();
  for (const r of rows) {
    if (!r.domain) continue;
    const key = `${r.provider}\u0000${r.domain}`;
    let a = byKey.get(key);
    if (!a) {
      a = {
        pages: 0,
        isAsset: false,
        assetTypes: new Set(),
        isDiscovery: false,
        discoveryTypes: new Set(),
        roleTypes: new Set(),
        entityNames: new Set(),
        confSum: 0,
        confN: 0,
      };
      byKey.set(key, a);
    }
    a.pages += 1;
    a.isAsset ||= Boolean(r.is_asset);
    a.isDiscovery ||= Boolean(r.is_discovery);
    if (r.asset_type) a.assetTypes.add(r.asset_type);
    if (r.discovery_type) a.discoveryTypes.add(r.discovery_type);
    if (r.role) a.roleTypes.add(r.role);
    if (r.entity_name?.trim()) a.entityNames.add(r.entity_name.trim());
    if (typeof r.confidence === 'number') {
      a.confSum += r.confidence;
      a.confN += 1;
    }
  }

  const upsert = db.prepare(
    `INSERT INTO domain_labels (domain, provider, pages, is_asset, asset_types, is_discovery,
                                discovery_types, role_types, entity_names, avg_confidence, updated_at)
     VALUES (@domain, @provider, @pages, @is_asset, @asset_types, @is_discovery,
             @discovery_types, @role_types, @entity_names, @avg_confidence, @updated_at)
     ON CONFLICT(domain, provider) DO UPDATE SET
       pages=excluded.pages, is_asset=excluded.is_asset, asset_types=excluded.asset_types,
       is_discovery=excluded.is_discovery, discovery_types=excluded.discovery_types,
       role_types=excluded.role_types, entity_names=excluded.entity_names,
       avg_confidence=excluded.avg_confidence, updated_at=excluded.updated_at`,
  );
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    for (const [key, a] of byKey) {
      const [provider, domain] = key.split('\u0000');
      upsert.run({
        domain,
        provider,
        pages: a.pages,
        is_asset: a.isAsset ? 1 : 0,
        asset_types: JSON.stringify([...a.assetTypes].sort()),
        is_discovery: a.isDiscovery ? 1 : 0,
        discovery_types: JSON.stringify([...a.discoveryTypes].sort()),
        role_types: JSON.stringify([...a.roleTypes].sort()),
        entity_names: JSON.stringify([...a.entityNames].sort()),
        avg_confidence: a.confN ? a.confSum / a.confN : 0,
        updated_at: now,
      });
    }
  });
  tx();
  return byKey.size;
}

async function runProvider(db: DB, provider: LabelProvider, args: Args): Promise<void> {
  const where = args.redo
    ? '1=1'
    : 'l.url_hash IS NULL';
  const sql = `SELECT p.url_hash, p.url, p.domain, p.title, p.text
               FROM pages p LEFT JOIN page_labels l ON l.url_hash = p.url_hash AND l.provider = ?
               WHERE ${where}
               ORDER BY ${args.random ? 'RANDOM()' : 'p.fetched_at DESC'}${args.limit > 0 ? ' LIMIT ' + args.limit : ''}`;
  const rows = db.prepare(sql).all(provider) as PageRow[];
  const lm = labelModel(provider);
  const concurrency = providerConcurrency(provider, args);
  console.log(pc.cyan(`[classify] ${provider} 待分类 ${rows.length} 页 | 模型 ${lm.model} | 并发 ${concurrency}${args.dryRun ? ' | DRY-RUN' : ''}`));
  if (!rows.length) return;

  const upsert = db.prepare(
    `INSERT INTO page_labels (url_hash, provider, is_asset, asset_type, is_discovery, discovery_type,
                              role, entity_name, confidence, evidence, model, labeled_at, raw_json)
     VALUES (@url_hash, @provider, @is_asset, @asset_type, @is_discovery, @discovery_type,
             @role, @entity_name, @confidence, @evidence, @model, @labeled_at, @raw_json)
     ON CONFLICT(url_hash, provider) DO UPDATE SET
       is_asset=excluded.is_asset, asset_type=excluded.asset_type,
       is_discovery=excluded.is_discovery, discovery_type=excluded.discovery_type,
       role=excluded.role, entity_name=excluded.entity_name, confidence=excluded.confidence,
       evidence=excluded.evidence, model=excluded.model, labeled_at=excluded.labeled_at,
       raw_json=excluded.raw_json`,
  );
  const countStmt = db.prepare('SELECT COUNT(*) c FROM links WHERE from_url_hash = ?');
  const anchorStmt = db.prepare(
    "SELECT anchor FROM links WHERE from_url_hash = ? AND anchor IS NOT NULL AND TRIM(anchor) <> '' LIMIT 12",
  );
  const loadLinks = (h: string): LinkInfo => ({
    count: (countStmt.get(h) as { c: number }).c,
    anchors: (anchorStmt.all(h) as Array<{ anchor: string }>).map((r) => r.anchor),
  });
  const writeLabel = (row: PageRow, label: PageLabel, rawJson: string): void => {
    if (args.dryRun) return;
    upsert.run({
      url_hash: row.url_hash,
      provider,
      is_asset: label.is_asset ? 1 : 0,
      asset_type: label.asset_type,
      is_discovery: label.is_discovery ? 1 : 0,
      discovery_type: label.discovery_type,
      role: label.role,
      entity_name: label.entity_name,
      confidence: label.confidence,
      evidence: label.evidence,
      model: lm.model,
      labeled_at: new Date().toISOString(),
      raw_json: rawJson,
    });
  };

  const liveRows = rows.filter((r) => bodyLen(r.text) >= MIN_BODY_CHARS);
  const emptyRows = rows.filter((r) => bodyLen(r.text) < MIN_BODY_CHARS);
  let done = 0, ok = 0, fail = 0, empties = 0;
  for (const row of emptyRows) {
    const label = emptyPageLabel();
    writeLabel(row, label, JSON.stringify(label));
    done++; ok++; empties++;
    console.log(`  [${done}/${rows.length}] ${pc.gray('empty')} ${pc.dim(row.domain ?? '')}`);
  }

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= liveRows.length) return;
      const row = liveRows[index];
      const classified = await classifyOne(row, lm, loadLinks(row.url_hash)).catch((e) => {
        console.error(pc.red(`  ✗ ${row.domain}: ${(e as Error).message}`));
        return null;
      });
      done++;
      if (!classified) { fail++; continue; }
      const { label, rawJson } = classified;
      ok++;
      writeLabel(row, label, rawJson);
      console.log(`  [${done}/${rows.length}] asset=${label.is_asset} discovery=${label.is_discovery} role=${label.role ?? '-'} ${pc.dim(row.domain ?? '')}`);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, liveRows.length) }, () => worker()),
  );
  console.log(pc.dim(`  ${provider}: 空页确定性标签 ${empties} 页（未耗 LLM）`));
  console.log(pc.cyan(`[classify] ${provider} 完成：成功 ${ok} / 失败 ${fail} / 共 ${done}`));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const providers = providersFor(args.model);
  const db = new Database(args.db) as DB;
  applySchema(db);

  if (args.rollupOnly) {
    const n = rollup(db, providers);
    console.log(pc.cyan(`[classify] rollup 完成：${n} 个 provider/domain 写入 domain_labels`));
    db.close();
    return;
  }

  await Promise.all(providers.map((provider) => runProvider(db, provider, args)));
  const cost = estimatedCostUsd();
  const tok = tokenSnapshot();
  console.log(pc.dim(`tokens pro in/out=${tok.proIn}/${tok.proOut} | 估算成本 $${cost.pro.toFixed(4)}`));
  if (!args.dryRun) {
    const n = rollup(db, providers);
    console.log(pc.cyan(`[classify] rollup：${n} 个 provider/domain 写入 domain_labels`));
  }
  db.close();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
