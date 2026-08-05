import Database from 'better-sqlite3';
import { normalizeEntityName } from '../core/taxonomy.js';
import { urlHash } from '../core/normalize.js';
import { settings, GENERIC_NOISE } from '../config.js';
import { classifyDomains, primaryDomain, isKnownDomain, canonicalizeCategory } from '../core/domains.js';
import { recordInstanceEdges } from '../storage/edges.js';
import { markSearchDirty } from '../storage/index-state.js';
import type { EntityKind, PageExtraction } from './schema.js';

import type { SqliteDatabase as DB } from '../storage/database.js';

export interface EntitySeed {
  canonical: string;
  kind: EntityKind;
  layer?: string | null;
  aliases?: string[];
  description?: string | null;
  homepage?: string | null;
  vendor_or_org?: string | null;
  favicon_hash?: string | null;
}

export interface EntityRow {
  entity_id: string;
  canonical: string;
  kind: string;
  layer: string | null;
  aliases: string | null;
  description: string | null;
  homepage: string | null;
  vendor_or_org: string | null;
  favicon_hash: string | null;
  instance_count: number;
  mention_count: number;
  needs_review: number;
}

export interface ResolveInput {
  surface: string;
  canonical: string | null;
  kind: EntityKind;
  layer?: string | null;
  confidence?: number;
}

export interface ResolveResult {
  entityId: string;
  created: boolean;
}

/** 元数据回填（软件：repo/homepage/vendor/license/lang/category；协议：category）。COALESCE 只补空。 */
interface EntityMeta {
  category?: string | null;
  repo_url?: string | null;
  homepage?: string | null;
  vendor_or_org?: string | null;
  license?: string | null;
  lang?: string | null;
}

/** entity_id：kind + canonical 归一后的稳定 id（避免不同 kind 归一后撞名，如 OpenWebRX/OpenWebRX+）。 */
export function entityIdOf(canonical: string, kind: EntityKind): string {
  return `${kind}:${normalizeEntityName(canonical)}`;
}

/** 归一化编辑距离相似度 [0,1]，用于近似归并（保守阈值，避免注册表噪声）。滚动两行 DP，O(min 长度) 内存。 */
export function similarityRatio(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return 1 - prev[n] / Math.max(m, n);
}

/**
 * 长度预筛：编辑距离下界是长度差，相似度上界 1-|m-n|/max。
 * 上界都不达阈值时直接跳过 DP，与全量计算结果完全一致。
 */
export function canReachThreshold(lenA: number, lenB: number, threshold: number): boolean {
  const max = Math.max(lenA, lenB);
  if (!max) return false;
  return 1 - Math.abs(lenA - lenB) / max >= threshold;
}

const MERGE_THRESHOLD = 0.9;

/** 通用技术黑名单（归一化）：全局 GENERIC_NOISE（与主题无关，进程内构建一次）。 */
const GENERIC_BLOCKLIST_SET: Set<string> = new Set(
  GENERIC_NOISE.genericBlocklist.map((s) => normalizeEntityName(s)),
);
const MIN_RELEVANCE = settings.EXTRACT?.MIN_RELEVANCE ?? 0.5;
// 逐实体领域相关度闸门：补页级 relevance 闸门的漏（相关页夹带的通用技术栈/人名/地名）。
// 仅当模型自评了 domain_relevance 且低于此才掉；未自评（null）时不拦（prompt 为主闸门）。
const ENTITY_MIN_DR = settings.EXTRACT?.ENTITY_MIN_DOMAIN_RELEVANCE ?? 0.6;

function isBlocked(name: string | null | undefined): boolean {
  if (!name) return false;
  return GENERIC_BLOCKLIST_SET.has(normalizeEntityName(name));
}

/** endpoint 解析：返回 {host, port, url}，无法解析或非服务地址返回 null。 */
function parseEndpoint(raw: string | null): { url: string; host: string | null; port: number | null } | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  try {
    const u = new URL(v.includes('://') ? v : `http://${v}`);
    if (!u.host) return null;
    const port = u.port ? Number(u.port) : null;
    return { url: u.toString(), host: u.host, port: Number.isFinite(port as number) ? port : null };
  } catch {
    return null;
  }
}

/**
 * 全局实体注册表：把每页抽取的 software/protocols/assets/aggregator 归并入库，
 * 增量维护 entities / entity_aliases / page_entities / asset_instances / aggregators，并落 page_extractions。
 */
export class EntityRegistry {
  private readonly aliasGet: ReturnType<DB['prepare']>;
  private readonly aliasPut: ReturnType<DB['prepare']>;
  private readonly entityGet: ReturnType<DB['prepare']>;
  private readonly entityByKind: ReturnType<DB['prepare']>;
  private readonly entityInsert: ReturnType<DB['prepare']>;
  private readonly entityBumpMention: ReturnType<DB['prepare']>;
  private readonly entityBumpInstance: ReturnType<DB['prepare']>;
  private readonly entityFill: ReturnType<DB['prepare']>;
  private readonly entityFillMeta: ReturnType<DB['prepare']>;
  private readonly pageEntityPut: ReturnType<DB['prepare']>;
  private readonly instancePut: ReturnType<DB['prepare']>;
  private readonly instanceExists: ReturnType<DB['prepare']>;
  private readonly aggregatorPut: ReturnType<DB['prepare']>;
  private readonly extractionPut: ReturnType<DB['prepare']>;
  private readonly extractionExists: ReturnType<DB['prepare']>;
  private readonly entityDomainPut: ReturnType<DB['prepare']>;
  private readonly entityCountStmt: Database.Statement<[], unknown>;
  private readonly batchId: string | null;

  constructor(
    private readonly db: DB,
    batchId: string | null = process.env.CRAWL_BATCH_ID?.trim() || null,
  ) {
    this.batchId = batchId;
    this.aliasGet = db.prepare('SELECT entity_id FROM entity_aliases WHERE alias_norm = ?');
    this.aliasPut = db.prepare('INSERT OR IGNORE INTO entity_aliases (alias_norm, entity_id) VALUES (@alias_norm, @entity_id)');
    this.entityGet = db.prepare('SELECT * FROM entities WHERE entity_id = ?');
    this.entityByKind = db.prepare(
      `SELECT entity_id, canonical, canonical_norm FROM entities
       WHERE kind = @kind AND norm_len BETWEEN @lo AND @hi`,
    );
    this.entityInsert = db.prepare(
      `INSERT OR IGNORE INTO entities
        (entity_id, canonical, kind, layer, category, canonical_norm, norm_len, aliases, description, homepage,
         vendor_or_org, repo_url, license, lang, favicon_hash, first_batch_id, instance_count, mention_count, needs_review,
         first_seen_page, updated_at)
       VALUES (@entity_id, @canonical, @kind, @layer, @category, @canonical_norm, @norm_len, @aliases, @description, @homepage,
         @vendor_or_org, @repo_url, @license, @lang, @favicon_hash, @first_batch_id, @instance_count, @mention_count, @needs_review,
         @first_seen_page, @updated_at)`,
    );
    this.entityBumpMention = db.prepare(
      'UPDATE entities SET mention_count = mention_count + 1, updated_at = @now WHERE entity_id = @entity_id',
    );
    this.entityBumpInstance = db.prepare(
      'UPDATE entities SET instance_count = instance_count + 1, updated_at = @now WHERE entity_id = @entity_id',
    );
    this.entityFill = db.prepare(
      `UPDATE entities SET layer = COALESCE(layer, @layer), updated_at = @updated_at WHERE entity_id = @entity_id`,
    );
    // 元数据回填：只补空字段（COALESCE），不覆盖已有值。
    this.entityFillMeta = db.prepare(
      `UPDATE entities SET
         category      = COALESCE(category, @category),
         repo_url      = COALESCE(repo_url, @repo_url),
         homepage      = COALESCE(homepage, @homepage),
         vendor_or_org = COALESCE(vendor_or_org, @vendor_or_org),
         license       = COALESCE(license, @license),
         lang          = COALESCE(lang, @lang),
         updated_at    = @updated_at
       WHERE entity_id = @entity_id`,
    );
    this.pageEntityPut = db.prepare(
      `INSERT OR IGNORE INTO page_entities (url_hash, entity_id, kind, role_in_page, confidence)
       VALUES (@url_hash, @entity_id, @kind, @role_in_page, @confidence)`,
    );
    this.instancePut = db.prepare(
      `INSERT OR REPLACE INTO asset_instances
        (instance_id, entity_id, software, url, host, port, ip, version, operator, location, lat, lon,
         freq_bands, access, online_status, fp_title, fp_favicon, fp_server, fp_path, source, domain_id, batch_id, first_seen, updated_at)
       VALUES (@instance_id, @entity_id, @software, @url, @host, @port, @ip, @version, @operator, @location, @lat, @lon,
         @freq_bands, @access, @online_status, @fp_title, @fp_favicon, @fp_server, @fp_path, @source, @domain_id, @batch_id,
         COALESCE((SELECT first_seen FROM asset_instances WHERE instance_id = @instance_id), @now), @now)`,
    );
    this.instanceExists = db.prepare('SELECT 1 FROM asset_instances WHERE instance_id = ?');
    this.aggregatorPut = db.prepare(
      `INSERT OR REPLACE INTO aggregators
        (url_hash, url, domain, agg_type, lists_software, listed_endpoints, listed_count, evidence, domain_id, batch_id, first_seen, updated_at)
       VALUES (@url_hash, @url, @domain, @agg_type, @lists_software, @listed_endpoints, @listed_count, @evidence, @domain_id, @batch_id,
         COALESCE((SELECT first_seen FROM aggregators WHERE url_hash = @url_hash), @now), @now)`,
    );
    this.extractionPut = db.prepare(
      `INSERT OR REPLACE INTO page_extractions
        (url_hash, page_class, relevance, summary, primary_topic, language, software_json, protocols_json,
         assets_json, aggregator_json, related_urls_json, keywords_json, extraction_confidence, model, extracted_at,
         primary_domain, domains_json)
       VALUES (@url_hash, @page_class, @relevance, @summary, @primary_topic, @language, @software_json, @protocols_json,
         @assets_json, @aggregator_json, @related_urls_json, @keywords_json, @extraction_confidence, @model, @extracted_at,
         @primary_domain, @domains_json)`,
    );
    this.entityDomainPut = db.prepare(
      `INSERT OR IGNORE INTO entity_domains (entity_id, domain_id, confidence, source, first_seen)
       VALUES (@entity_id, @domain_id, @confidence, @source, @first_seen)`,
    );
    this.extractionExists = db.prepare('SELECT 1 FROM page_extractions WHERE url_hash = ?');
    this.entityCountStmt = db.prepare('SELECT COUNT(*) AS c FROM entities');
    this.backfillNorm();
  }

  /** 旧库回填 canonical_norm / norm_len（幂等，只处理缺失行）。 */
  private backfillNorm(): void {
    const rows = this.db
      .prepare('SELECT entity_id, canonical FROM entities WHERE canonical_norm IS NULL')
      .all() as Array<{ entity_id: string; canonical: string }>;
    if (!rows.length) return;
    const upd = this.db.prepare('UPDATE entities SET canonical_norm = @n, norm_len = @l WHERE entity_id = @entity_id');
    this.db.transaction(() => {
      for (const r of rows) {
        const n = normalizeEntityName(r.canonical);
        upd.run({ entity_id: r.entity_id, n, l: n.length });
      }
    })();
  }

  /** 冷启动预置已知实体（KiwiSDR/OpenWebRX…）。 */
  seed(seeds: EntitySeed[]): void {
    const tx = this.db.transaction((items: EntitySeed[]) => {
      const now = new Date().toISOString();
      for (const s of items) {
        const id = entityIdOf(s.canonical, s.kind);
        const aliases = [s.canonical, ...(s.aliases ?? [])];
        const norm = normalizeEntityName(s.canonical);
        this.entityInsert.run({
          entity_id: id,
          canonical: s.canonical,
          kind: s.kind,
          layer: s.layer ?? null,
          category: null,
          canonical_norm: norm,
          norm_len: norm.length,
          aliases: JSON.stringify([...new Set(aliases)]),
          description: s.description ?? null,
          homepage: s.homepage ?? null,
          vendor_or_org: s.vendor_or_org ?? null,
          repo_url: null,
          license: null,
          lang: null,
          favicon_hash: s.favicon_hash ?? null,
          first_batch_id: null,
          instance_count: 0,
          mention_count: 0,
          needs_review: 0,
          first_seen_page: null,
          updated_at: now,
        });
        for (const a of aliases) this.aliasPut.run({ alias_norm: normalizeEntityName(a), entity_id: id });
      }
    });
    tx(seeds);
  }

  /** 归并单个实体提及，返回其 entity_id。 */
  resolve(input: ResolveInput, pageHash: string | null): ResolveResult {
    const canonicalName = input.canonical?.trim() || input.surface.trim();
    const aliasNorm = normalizeEntityName(input.surface);
    const canonNorm = normalizeEntityName(canonicalName);
    const now = new Date().toISOString();

    // 1) 别名命中（surface 或 canonical）。
    const hit = (this.aliasGet.get(aliasNorm) ?? this.aliasGet.get(canonNorm)) as { entity_id: string } | undefined;
    if (hit) {
      this.aliasPut.run({ alias_norm: aliasNorm, entity_id: hit.entity_id });
      this.entityFill.run({ entity_id: hit.entity_id, layer: input.layer ?? null, updated_at: now });
      return { entityId: hit.entity_id, created: false };
    }

    const cid = entityIdOf(canonicalName, input.kind);
    // 2) entity_id 直接存在。
    if (this.entityGet.get(cid)) {
      this.aliasPut.run({ alias_norm: aliasNorm, entity_id: cid });
      this.aliasPut.run({ alias_norm: canonNorm, entity_id: cid });
      return { entityId: cid, created: false };
    }

    // 3) 与同类已有 canonical 高相似 → 并入。
    const len = canonNorm.length;
    const kin = this.entityByKind.all({
      kind: input.kind,
      lo: Math.ceil(len * MERGE_THRESHOLD),
      hi: len > 0 ? Math.floor(len / MERGE_THRESHOLD) : 0,
    }) as Array<{ entity_id: string; canonical: string; canonical_norm: string | null }>;
    for (const e of kin) {
      const eNorm = e.canonical_norm ?? normalizeEntityName(e.canonical);
      if (!canReachThreshold(canonNorm.length, eNorm.length, MERGE_THRESHOLD)) continue;
      if (similarityRatio(canonNorm, eNorm) >= MERGE_THRESHOLD) {
        this.aliasPut.run({ alias_norm: aliasNorm, entity_id: e.entity_id });
        this.aliasPut.run({ alias_norm: canonNorm, entity_id: e.entity_id });
        return { entityId: e.entity_id, created: false };
      }
    }

    // 4) 新建（低置信标 needs_review）。
    this.entityInsert.run({
      entity_id: cid,
      canonical: canonicalName,
      kind: input.kind,
      layer: input.layer ?? null,
      category: null,
      canonical_norm: canonNorm,
      norm_len: canonNorm.length,
      aliases: JSON.stringify([...new Set([input.surface, canonicalName])]),
      description: null,
      homepage: null,
      vendor_or_org: null,
      repo_url: null,
      license: null,
      lang: null,
      favicon_hash: null,
      first_batch_id: this.batchId,
      instance_count: 0,
      mention_count: 0,
      needs_review: (input.confidence ?? 1) < 0.5 ? 1 : 0,
      first_seen_page: pageHash,
      updated_at: now,
    });
    this.aliasPut.run({ alias_norm: aliasNorm, entity_id: cid });
    this.aliasPut.run({ alias_norm: canonNorm, entity_id: cid });
    return { entityId: cid, created: true };
  }

  /** 给实体打领域标签（多对多，INSERT OR IGNORE：首次命中的 source/confidence 留存）。 */
  private tagDomains(
    entityId: string,
    domainIds: Iterable<string>,
    source: string,
    confidence: number,
    now: string,
  ): void {
    for (const domain_id of new Set(domainIds)) {
      if (!isKnownDomain(domain_id)) continue;
      this.entityDomainPut.run({ entity_id: entityId, domain_id, confidence, source, first_seen: now });
    }
  }

  private fillMeta(entityId: string, meta: EntityMeta): void {
    this.entityFillMeta.run({
      entity_id: entityId,
      category: meta.category ?? null,
      repo_url: meta.repo_url ?? null,
      homepage: meta.homepage ?? null,
      vendor_or_org: meta.vendor_or_org ?? null,
      license: meta.license ?? null,
      lang: meta.lang ?? null,
      updated_at: new Date().toISOString(),
    });
  }

  /**
   * 保存一页的抽取结果并更新全局注册表。relevance 低于阈值只落记录、不建实体/实例（止噪声）。
   * 返回本页涉及实体/实例数，以及**本页首次新建**的实体（供生成搜索关键词）。
   */
  saveExtraction(
    pageHash: string,
    ext: PageExtraction,
    model: string,
    pageUrl: string | null = null,
    domain: string | null = null,
  ): { entities: number; instances: number; created: Array<{ entityId: string; canonical: string; kind: EntityKind; domain: string | null }> } {
    const now = new Date().toISOString();
    const created: Array<{ entityId: string; canonical: string; kind: EntityKind; domain: string | null }> = [];

    // 领域判定：LLM 信号（primary_domain/domains）⊕ 规则分类器（基于本页文本）。
    const llmDomains = [ext.primary_domain, ...(ext.domains ?? [])].filter((d): d is string => isKnownDomain(d));
    const pageText = [
      ext.summary,
      ext.primary_topic,
      (ext.keywords ?? []).join(' '),
      ext.software.map((s) => `${s.canonical ?? ''} ${s.name} ${s.category}`).join(' '),
      ext.protocols.map((p) => `${p.canonical ?? ''} ${p.name}`).join(' '),
      (ext.hardware ?? []).map((h) => `${h.canonical ?? ''} ${h.name} ${h.category}`).join(' '),
      domain ?? '',
    ].join(' ');
    const pageDomains = new Set<string>([...llmDomains, ...classifyDomains(pageText).map((d) => d.domain_id)]);
    const pagePrimary =
      (isKnownDomain(ext.primary_domain) ? ext.primary_domain : null) ?? primaryDomain(pageText);

    return this.db.transaction(() => {
      this.extractionPut.run({
        url_hash: pageHash,
        page_class: ext.page_class,
        relevance: ext.relevance,
        summary: ext.summary,
        primary_topic: ext.primary_topic,
        language: ext.language,
        software_json: JSON.stringify(ext.software),
        protocols_json: JSON.stringify(ext.protocols),
        assets_json: JSON.stringify(ext.assets),
        aggregator_json: ext.aggregator ? JSON.stringify(ext.aggregator) : null,
        related_urls_json: JSON.stringify(ext.related_urls),
        keywords_json: JSON.stringify(ext.keywords),
        extraction_confidence: ext.extraction_confidence,
        model,
        extracted_at: now,
        primary_domain: pagePrimary,
        domains_json: JSON.stringify([...pageDomains]),
      });

      let entities = 0;
      let instances = 0;

      // 给实体打域：实体自身文本命中的域（高信）⊕ 本页主域（中信）。
      const tagEntity = (entityId: string, selfText: string): void => {
        this.tagDomains(entityId, classifyDomains(selfText).map((d) => d.domain_id), 'rule', 0.9, now);
        if (pagePrimary) this.tagDomains(entityId, [pagePrimary], 'rule', 0.5, now);
      };

      // 实体主域：优先实体自身文本命中的域（高信），回落本页主域；供 domain 闸门（关键词自强化）判定。
      const entityDomain = (selfText: string): string | null =>
        classifyDomains(selfText).map((d) => d.domain_id)[0] ?? pagePrimary;

      // relevance 闸门：不相关页只留抽取记录，不污染注册表。
      if (ext.relevance < MIN_RELEVANCE) return { entities, instances, created };

      // ① 软件实体（回填 repo/homepage/vendor/license/lang/category）。
      for (const s of ext.software) {
        const canonical = s.canonical?.trim() || s.name.trim();
        if (isBlocked(canonical) || isBlocked(s.name)) continue;
        if (s.domain_relevance != null && s.domain_relevance < ENTITY_MIN_DR) continue;
        const res = this.resolve({ surface: s.name, canonical, kind: 'software', confidence: 1 }, pageHash);
        const selfText = `${canonical} ${s.category} ${s.evidence ?? ''} ${(s.runs_on_hardware ?? []).join(' ')}`;
        if (res.created) created.push({ entityId: res.entityId, canonical, kind: 'software', domain: entityDomain(selfText) });
        this.fillMeta(res.entityId, {
          category: canonicalizeCategory('software', s.category),
          repo_url: s.repo_url,
          homepage: s.homepage,
          vendor_or_org: s.vendor_or_org,
          license: s.license,
          lang: s.lang,
        });
        tagEntity(res.entityId, selfText);
        const info = this.pageEntityPut.run({
          url_hash: pageHash,
          entity_id: res.entityId,
          kind: 'software',
          role_in_page: 'subject',
          confidence: 1,
        });
        if (info.changes > 0) {
          this.entityBumpMention.run({ now, entity_id: res.entityId });
          entities++;
        }
      }

      // ①b 硬件/设备实体（一等实体：水听器/声学modem/声呐/接收机…）。
      for (const h of ext.hardware ?? []) {
        const canonical = h.canonical?.trim() || h.name.trim();
        if (!canonical || isBlocked(canonical) || isBlocked(h.name)) continue;
        if (h.domain_relevance != null && h.domain_relevance < ENTITY_MIN_DR) continue;
        const res = this.resolve({ surface: h.name, canonical, kind: 'hardware', confidence: 1 }, pageHash);
        const selfText = `${canonical} ${h.category} ${h.evidence ?? ''}`;
        if (res.created) created.push({ entityId: res.entityId, canonical, kind: 'hardware', domain: entityDomain(selfText) });
        this.fillMeta(res.entityId, {
          category: canonicalizeCategory('hardware', h.category),
          homepage: h.homepage,
          vendor_or_org: h.vendor_or_org,
        });
        tagEntity(res.entityId, selfText);
        const info = this.pageEntityPut.run({
          url_hash: pageHash,
          entity_id: res.entityId,
          kind: 'hardware',
          role_in_page: 'subject',
          confidence: 1,
        });
        if (info.changes > 0) {
          this.entityBumpMention.run({ now, entity_id: res.entityId });
          entities++;
        }
      }

      // ② 协议实体（带 category）。
      for (const p of ext.protocols) {
        const canonical = p.canonical?.trim() || p.name.trim();
        if (isBlocked(canonical) || isBlocked(p.name)) continue;
        const res = this.resolve({ surface: p.name, canonical, kind: 'protocol', confidence: 1 }, pageHash);
        const selfText = `${canonical} ${p.category} ${p.evidence ?? ''}`;
        if (res.created) created.push({ entityId: res.entityId, canonical, kind: 'protocol', domain: entityDomain(selfText) });
        this.fillMeta(res.entityId, { category: canonicalizeCategory('protocol', p.category) });
        tagEntity(res.entityId, selfText);
        const info = this.pageEntityPut.run({
          url_hash: pageHash,
          entity_id: res.entityId,
          kind: 'protocol',
          role_in_page: 'subject',
          confidence: 1,
        });
        if (info.changes > 0) {
          this.entityBumpMention.run({ now, entity_id: res.entityId });
          entities++;
        }
      }

      // ③ 资产实例：必须有可达 endpoint + 归属软件。
      for (const a of ext.assets) {
        const ep = parseEndpoint(a.endpoint);
        if (!ep) continue;
        const swName = a.software?.trim();
        if (!swName || isBlocked(swName)) continue;
        const swRes = this.resolve({ surface: swName, canonical: swName, kind: 'software', confidence: 1 }, pageHash);
        const swSelfText = `${swName} ${a.location ?? ''} ${(a.freq_bands ?? []).join(' ')} ${a.evidence ?? ''}`;
        if (swRes.created) created.push({ entityId: swRes.entityId, canonical: swName, kind: 'software', domain: entityDomain(swSelfText) });
        tagEntity(swRes.entityId, swSelfText);
        // 资产页也是该软件的页面证据：登记 page_entities，供摘要 pages 兜底取正文；首次登记 bump mention。
        const swPeInfo = this.pageEntityPut.run({
          url_hash: pageHash,
          entity_id: swRes.entityId,
          kind: 'software',
          role_in_page: 'mentioned',
          confidence: 0.8,
        });
        if (swPeInfo.changes > 0) {
          this.entityBumpMention.run({ now, entity_id: swRes.entityId });
          entities++;
        }
        const instanceId = urlHash(ep.url);
        const existed = this.instanceExists.get(instanceId);
        this.instancePut.run({
          instance_id: instanceId,
          entity_id: swRes.entityId,
          software: swName,
          url: ep.url,
          host: a.host ?? ep.host,
          port: a.port ?? ep.port,
          ip: a.ip,
          version: a.version,
          operator: a.operator,
          location: a.location,
          lat: a.lat,
          lon: a.lon,
          freq_bands: JSON.stringify(a.freq_bands),
          access: a.access,
          online_status: a.online_status,
          fp_title: a.fingerprint.title,
          fp_favicon: a.fingerprint.favicon_hash,
          fp_server: a.fingerprint.server,
          fp_path: a.fingerprint.path_sig,
          source: 'extract',
          domain_id: pagePrimary,
          batch_id: this.batchId,
          now,
        });
        // 增量写图边：asset --instance_of--> entity、asset --in_domain--> domain（保留首次 first_seen）。
        recordInstanceEdges(this.db, instanceId, swRes.entityId, pagePrimary);
        if (!existed) {
          this.entityBumpInstance.run({ now, entity_id: swRes.entityId });
          instances++;
        }
      }

      // ④ 聚合站。
      if (ext.aggregator) {
        this.aggregatorPut.run({
          url_hash: pageHash,
          url: pageUrl,
          domain,
          agg_type: ext.aggregator.agg_type,
          lists_software: JSON.stringify(ext.aggregator.lists_software),
          listed_endpoints: JSON.stringify(ext.aggregator.listed_endpoints),
          listed_count: ext.aggregator.listed_count,
          evidence: ext.aggregator.evidence,
          domain_id: pagePrimary,
          batch_id: this.batchId,
          now,
        });
      }

      // 有新实体/实例入库 → 标记搜索索引为脏，供服务端增量 reindex。
      if (entities > 0 || instances > 0) markSearchDirty(this.db);
      return { entities, instances, created };
    })();
  }

  entityCount(): number {
    return (this.entityCountStmt.get() as { c: number }).c;
  }

  getEntity(entityId: string): EntityRow | undefined {
    return this.entityGet.get(entityId) as EntityRow | undefined;
  }

  hasExtraction(pageHash: string): boolean {
    return !!this.extractionExists.get(pageHash);
  }
}
