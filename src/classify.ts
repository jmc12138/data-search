import Database from 'better-sqlite3';
import { z } from 'zod';
import pc from 'picocolors';
import { settings } from './config.js';
import {
  pro,
  MODEL_PRO,
  PRO_MAX_TOKENS,
  runConcurrent,
  parseJsonLoose,
  addUsage,
  tokenSnapshot,
  estimatedCostUsd,
} from './llm.js';

/* ============================================================
 * 网页分类：deepseek-v4-pro 逐页出「器网链云」5-facet 结构化标签。
 * 结果落 page_labels 表（schema.sql 已建）。
 * 用法：npm run classify -- [--limit N] [--redo] [--concurrency N] [--dry-run] [--db path]
 * ============================================================ */

type DB = InstanceType<typeof Database>;

const KEEP = ['keep', 'drop_lowinfo', 'drop_offtopic', 'borderline'] as const;
const LAYERS = ['器', '网', '链', '云'] as const;
const ROLES = [
  'vendor', 'distributor', 'network_platform', 'software_project',
  'community_forum', 'academic', 'blog_tutorial', 'org_gov_standard', 'directory_list',
] as const;
const SEED = ['hub', 'entity', 'mention', 'dead_end'] as const;
const SIGNALS = [
  'SDR-HF/VHF无线电', '航海AIS', '航空ADS-B', '卫星地面站', '安防监控视频',
  '声波/声学', 'APRS/其他业余数据', '雷电/气象', '其他',
] as const;

const LabelSchema = z.object({
  keep: z.enum(KEEP),
  qwl_layers: z.array(z.enum(LAYERS)).default([]),
  role: z.enum(ROLES).nullable().default(null),
  seed_value: z.enum(SEED),
  signal_domains: z.array(z.enum(SIGNALS)).default([]),
  entity_name: z.string().nullable().default(null),
  confidence: z.number().min(0).max(1).default(0),
  evidence: z.string().default(''),
});
type Label = z.infer<typeof LabelSchema>;

const SYSTEM_PROMPT = `你是「器网链云」传感资产分类器，服务于一个无线电/声波信号侦收资产发现系统。
给你一个网页（标题+正文节选+域名），你要判断它在下面 5 个维度上的标签，并只输出一个 JSON（不要任何解释、不要 markdown 代码块）。

【领域】带网口、可远程访问/控制的开源 SDR（软件定义无线电）及声波传感设备，监听 HF/VHF 等信号；覆盖服务端软件与硬件设备，最好是能在线访问的实例。

【器网链云 定义 — 四层都是"传感X"】
- 器=传感器：单个传感器本体 + 操作它的软件（接收/流化/控制单台设备）。硬件(RTL-SDR/HackRF/USRP/RX-888/Airspy/SDRplay/SunSDR、安防摄像头 Avigilon/Axis) 与其服务端/客户端软件(OpenWebRX/SpyServer/SDR#/piaware/fr24feed) 都算。
- 网=传感网：聚合多个传感器、提供在线访问/可视化/目录的网络或平台/实例(websdr.org、kiwisdr.com、marinetraffic、adsbexchange、flightradar24、satnogs、liveatc)。
- 链=传感链：把节点互联/中继的系统与协议(EchoLink、AllStarLink、BrandMeister、D-STAR、AREDN、TGIF、HamSphere、hamnet)。注意：链≠供应链。
- 云=传感云：汇聚/分发传感数据的云/IoT 平台(Kaa IoT、FlightAware、OpenSky、ThingsBoard、EMQX)。
说明：同名可两层都占(KiwiSDR 设备=器，kiwisdr.com=网)；分销商/商城不属于器网链云，只标 role=distributor。

【5 个维度】
1. keep(单选)：keep=与无线电/声波/信号/物联感知相关且有信息量；drop_lowinfo=沾边但无信息量(视频内容站/购物带货/图库/应用商店/泛科普培训/招聘/营销)；drop_offtopic=页面正常但跟领域无关；borderline=拿不准。注意"安防监控摄像头"属于传感器，是 keep，不是 drop。
   特例(重要)：若正文明显是**抓取失败/被拦截页面**——验证码、"Checking your browser"、Cloudflare 拦截、JS 未渲染、Grafana/服务报错页、空白、乱码——这是抓取质量问题、不代表站点本身没价值，此时一律 keep=borderline（**不要** drop_*），seed_value=dead_end，evidence 注明"抓取失败/空页"，以便后续重爬且避免误拉黑好域名。
2. qwl_layers(多选，可空)：器/网/链/云。drop 时给 []。
3. role(单选)：vendor/distributor/network_platform/software_project/community_forum/academic/blog_tutorial/org_gov_standard/directory_list。
4. seed_value(单选，衡量"能否从此页挖到更多资产")：hub=大量指向实体的外链(清单/目录/聚合/成员列表)；entity=本身就是一个器网链云实体；mention=提到实体但外链少(博客/论文/帖子)；dead_end=无外链价值(登录墙/验证码/单图页)。
5. signal_domains(多选，可空)：SDR-HF/VHF无线电、航海AIS、航空ADS-B、卫星地面站、安防监控视频、声波/声学、APRS/其他业余数据、雷电/气象、其他。

【输出 JSON 格式】
{"keep":"...","qwl_layers":["..."],"role":"...","seed_value":"...","signal_domains":["..."],"entity_name":null或规范名,"confidence":0.0到1.0,"evidence":"正文里支持判断的一句话"}`;

function fewShot(): Array<{ role: 'user' | 'assistant'; content: string }> {
  return [
    {
      role: 'user',
      content: buildUserContent('airspy.com', 'Airspy - SDR receivers', 'Airspy is a line of Software-Defined Radio (SDR) receivers... buy Airspy R2, Airspy HF+ Discovery hardware.'),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        keep: 'keep', qwl_layers: ['器'], role: 'vendor', seed_value: 'entity',
        signal_domains: ['SDR-HF/VHF无线电'], entity_name: 'Airspy', confidence: 0.95,
        evidence: 'Airspy is a line of Software-Defined Radio (SDR) receivers',
      }),
    },
    {
      role: 'user',
      content: buildUserContent('websdr.org', 'WebSDR', 'A WebSDR is a Software-Defined Radio receiver connected to the internet, allowing many listeners to listen and tune simultaneously. Below is a list of currently active WebSDR servers around the world...'),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        keep: 'keep', qwl_layers: ['网'], role: 'directory_list', seed_value: 'hub',
        signal_domains: ['SDR-HF/VHF无线电'], entity_name: 'WebSDR', confidence: 0.96,
        evidence: 'a list of currently active WebSDR servers around the world',
      }),
    },
    {
      role: 'user',
      content: buildUserContent('gettyimages.com', 'Radio Antenna Photos', '44 photos & high res pictures. Browse and buy stock images.'),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        keep: 'drop_lowinfo', qwl_layers: [], role: 'directory_list', seed_value: 'dead_end',
        signal_domains: [], entity_name: null, confidence: 0.9, evidence: 'stock images 图库无信息量',
      }),
    },
  ];
}

function buildUserContent(domain: string, title: string, text: string): string {
  const body = (text || '').replace(/\s+/g, ' ').slice(0, 6000);
  return `域名: ${domain}\n标题: ${title || '(无)'}\n正文节选:\n${body || '(无正文)'}`;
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

async function classifyOne(row: PageRow): Promise<Label | null> {
  const client = pro();
  const resp = await client.chat.completions.create({
    model: MODEL_PRO,
    max_tokens: PRO_MAX_TOKENS,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      ...fewShot(),
      { role: 'user', content: buildUserContent(row.domain ?? '', row.title ?? '', row.text ?? '') },
    ],
  });
  addUsage('pro', resp.usage as never);
  const raw = resp.choices[0]?.message?.content ?? '';
  if (!raw.trim()) return null;
  const parsed = LabelSchema.safeParse(parseJsonLoose(stripFences(raw)));
  if (!parsed.success) {
    console.error(pc.yellow(`  ⚠ ${row.domain} 解析失败: ${parsed.error.issues[0]?.message}`));
    return null;
  }
  return parsed.data;
}

interface Args {
  limit: number;
  redo: boolean;
  concurrency: number;
  dryRun: boolean;
  random: boolean;
  rollupOnly: boolean;
  db: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { limit: 0, redo: false, concurrency: 8, dryRun: false, random: false, rollupOnly: false, db: settings.DB_PATH };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--limit') a.limit = Number(argv[++i]);
    else if (t === '--redo') a.redo = true;
    else if (t === '--concurrency') a.concurrency = Number(argv[++i]);
    else if (t === '--dry-run') a.dryRun = true;
    else if (t === '--random') a.random = true;
    else if (t === '--rollup-only') a.rollupOnly = true;
    else if (t === '--db') a.db = argv[++i];
  }
  return a;
}

const SEED_RANK: Record<string, number> = { hub: 3, entity: 2, mention: 1, dead_end: 0 };
const KEEP_RANK: Record<string, number> = { keep: 3, borderline: 2, drop_offtopic: 1, drop_lowinfo: 0 };

interface PLRow {
  domain: string | null;
  keep: string;
  qwl_layers: string;
  role: string | null;
  seed_value: string;
  signal_domains: string;
  entity_name: string | null;
  confidence: number | null;
}

/** 把 page_labels 按域名聚合进 domain_labels。 */
function rollup(db: DB): number {
  const rows = db
    .prepare(
      `SELECT p.domain, l.keep, l.qwl_layers, l.role, l.seed_value, l.signal_domains, l.entity_name, l.confidence
       FROM page_labels l JOIN pages p ON p.url_hash = l.url_hash
       WHERE p.domain IS NOT NULL`,
    )
    .all() as PLRow[];

  interface Agg {
    pages: number;
    keep: string;
    layers: Set<string>;
    roles: Map<string, number>;
    seed: string;
    signals: Set<string>;
    entities: Set<string>;
    confSum: number;
    confN: number;
  }
  const byDomain = new Map<string, Agg>();
  const parseArr = (s: string): string[] => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; } };

  for (const r of rows) {
    const dom = r.domain!;
    let a = byDomain.get(dom);
    if (!a) { a = { pages: 0, keep: r.keep, layers: new Set(), roles: new Map(), seed: r.seed_value, signals: new Set(), entities: new Set(), confSum: 0, confN: 0 }; byDomain.set(dom, a); }
    a.pages += 1;
    if ((KEEP_RANK[r.keep] ?? -1) > (KEEP_RANK[a.keep] ?? -1)) a.keep = r.keep;
    for (const x of parseArr(r.qwl_layers)) a.layers.add(x);
    for (const x of parseArr(r.signal_domains)) a.signals.add(x);
    if (r.role) a.roles.set(r.role, (a.roles.get(r.role) ?? 0) + 1);
    if ((SEED_RANK[r.seed_value] ?? -1) > (SEED_RANK[a.seed] ?? -1)) a.seed = r.seed_value;
    if (r.entity_name && r.entity_name.trim()) a.entities.add(r.entity_name.trim());
    if (typeof r.confidence === 'number') { a.confSum += r.confidence; a.confN += 1; }
  }

  const upsert = db.prepare(
    `INSERT INTO domain_labels (domain, pages, keep, qwl_layers, role, seed_value, signal_domains, entity_names, avg_confidence, updated_at)
     VALUES (@domain, @pages, @keep, @qwl_layers, @role, @seed_value, @signal_domains, @entity_names, @avg_confidence, @updated_at)
     ON CONFLICT(domain) DO UPDATE SET
       pages=excluded.pages, keep=excluded.keep, qwl_layers=excluded.qwl_layers, role=excluded.role,
       seed_value=excluded.seed_value, signal_domains=excluded.signal_domains, entity_names=excluded.entity_names,
       avg_confidence=excluded.avg_confidence, updated_at=excluded.updated_at`,
  );
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    for (const [domain, a] of byDomain) {
      let topRole: string | null = null, topN = -1;
      for (const [role, n] of a.roles) if (n > topN) { topN = n; topRole = role; }
      upsert.run({
        domain,
        pages: a.pages,
        keep: a.keep,
        qwl_layers: JSON.stringify([...a.layers]),
        role: topRole,
        seed_value: a.seed,
        signal_domains: JSON.stringify([...a.signals]),
        entity_names: JSON.stringify([...a.entities]),
        avg_confidence: a.confN ? a.confSum / a.confN : 0,
        updated_at: now,
      });
    }
  });
  tx();
  return byDomain.size;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const db = new Database(args.db) as DB;
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS page_labels (
    url_hash TEXT PRIMARY KEY, keep TEXT, qwl_layers TEXT, role TEXT, seed_value TEXT,
    signal_domains TEXT, entity_name TEXT, confidence REAL, evidence TEXT,
    model TEXT, labeled_at TEXT, raw_json TEXT);
   CREATE INDEX IF NOT EXISTS idx_labels_keep ON page_labels(keep);
   CREATE INDEX IF NOT EXISTS idx_labels_seed ON page_labels(seed_value);
   CREATE TABLE IF NOT EXISTS domain_labels (
    domain TEXT PRIMARY KEY, pages INTEGER, keep TEXT, qwl_layers TEXT, role TEXT,
    seed_value TEXT, signal_domains TEXT, entity_names TEXT, avg_confidence REAL, updated_at TEXT);
   CREATE INDEX IF NOT EXISTS idx_dlabels_keep ON domain_labels(keep);
   CREATE INDEX IF NOT EXISTS idx_dlabels_seed ON domain_labels(seed_value);`);

  if (args.rollupOnly) {
    const n = rollup(db);
    console.log(pc.cyan(`[classify] rollup 完成：${n} 个域名写入 domain_labels`));
    db.close();
    return;
  }

  const where = args.redo
    ? "p.status='ok'"
    : "p.status='ok' AND l.url_hash IS NULL";
  const sql = `SELECT p.url_hash, p.url, p.domain, p.title, p.text
               FROM pages p LEFT JOIN page_labels l ON l.url_hash = p.url_hash
               WHERE ${where}
               ORDER BY ${args.random ? 'RANDOM()' : 'p.fetched_at DESC'}${args.limit > 0 ? ' LIMIT ' + args.limit : ''}`;
  const rows = db.prepare(sql).all() as PageRow[];

  console.log(pc.cyan(`[classify] 待分类 ${rows.length} 页 | 模型 ${MODEL_PRO} | 并发 ${args.concurrency}${args.dryRun ? ' | DRY-RUN' : ''}`));
  if (!rows.length) { db.close(); return; }

  const upsert = db.prepare(
    `INSERT INTO page_labels (url_hash, keep, qwl_layers, role, seed_value, signal_domains,
                              entity_name, confidence, evidence, model, labeled_at, raw_json)
     VALUES (@url_hash, @keep, @qwl_layers, @role, @seed_value, @signal_domains,
             @entity_name, @confidence, @evidence, @model, @labeled_at, @raw_json)
     ON CONFLICT(url_hash) DO UPDATE SET
       keep=excluded.keep, qwl_layers=excluded.qwl_layers, role=excluded.role,
       seed_value=excluded.seed_value, signal_domains=excluded.signal_domains,
       entity_name=excluded.entity_name, confidence=excluded.confidence,
       evidence=excluded.evidence, model=excluded.model, labeled_at=excluded.labeled_at,
       raw_json=excluded.raw_json`,
  );

  let done = 0, ok = 0, fail = 0;
  const origConc = settings.LLM_CONCURRENCY;
  // 简单起见按 args.concurrency 分批（llm.ts 的 limiter 上限更高，不冲突）
  const batchSize = args.concurrency > 0 ? args.concurrency : 8;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const results = await runConcurrent(
      batch.map((row) => async () => ({ row, label: await classifyOne(row).catch((e) => { console.error(pc.red(`  ✗ ${row.domain}: ${e.message}`)); return null; }) })),
    );
    for (const { row, label } of results) {
      done++;
      if (!label) { fail++; continue; }
      ok++;
      if (!args.dryRun) {
        upsert.run({
          url_hash: row.url_hash,
          keep: label.keep,
          qwl_layers: JSON.stringify(label.qwl_layers),
          role: label.role,
          seed_value: label.seed_value,
          signal_domains: JSON.stringify(label.signal_domains),
          entity_name: label.entity_name,
          confidence: label.confidence,
          evidence: label.evidence,
          model: MODEL_PRO,
          labeled_at: new Date().toISOString(),
          raw_json: JSON.stringify(label),
        });
      }
      const layers = label.qwl_layers.join('') || '-';
      console.log(`  [${done}/${rows.length}] ${pc.green(label.keep)} 器网链云:${layers} ${label.seed_value} <${label.role ?? '-'}> ${pc.dim(row.domain ?? '')}`);
    }
  }
  void origConc;

  const cost = estimatedCostUsd();
  const tok = tokenSnapshot();
  console.log(pc.cyan(`\n[classify] 完成：成功 ${ok} / 失败 ${fail} / 共 ${done}`));
  console.log(pc.dim(`  tokens pro in/out=${tok.proIn}/${tok.proOut} | 估算成本 $${cost.pro.toFixed(4)}`));
  if (!args.dryRun) {
    const n = rollup(db);
    console.log(pc.cyan(`[classify] rollup：${n} 个域名写入 domain_labels`));
  }
  db.close();
}

main().catch((e) => {
  console.error(pc.red(`致命错误: ${e.stack ?? e}`));
  process.exit(1);
});
