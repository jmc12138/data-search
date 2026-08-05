import type { SqliteDatabase } from '../storage/database.js';
import { recordConflict, recordPublishMap, recordPublishedHistory } from './audit.js';
import { stableContentHash } from './keys.js';
import { decidePageMerge, decideTimestampedMerge, mergeNonEmptyFields, summarizeForHistory } from './merge-policy.js';
import { readEntityBundle } from './source-reader.js';
import {
  findTargetInstance,
  instanceContentHash,
  recordEntityMap,
  recordEntitySource,
  reportIdentityConflict,
  resolveTargetEntity,
} from './entity-mapper.js';
import type { EntityBundle, PageBundle, PublishContext, ReferenceBundle, RunSnapshot, SqlRow } from './types.js';

export interface MergeCounts {
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  conflicts: number;
}

function counts(): MergeCounts {
  return { inserted: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0 };
}

function add(left: MergeCounts, right: MergeCounts): MergeCounts {
  left.inserted += right.inserted;
  left.updated += right.updated;
  left.unchanged += right.unchanged;
  left.skipped += right.skipped;
  left.conflicts += right.conflicts;
  return left;
}

function value(row: SqlRow, key: string): unknown {
  return row[key] ?? null;
}

function now(): string {
  return new Date().toISOString();
}

function previousPublishedSource(db: SqliteDatabase, tableName: string, targetKey: string): string {
  const row = db.prepare(
    `SELECT source_id
       FROM publish_record_map
      WHERE table_name=? AND target_key=?
      ORDER BY published_at DESC, source_id DESC
      LIMIT 1`,
  ).get(tableName, targetKey) as { source_id?: string } | undefined;
  return row?.source_id ?? 'legacy-main';
}

interface EntityChildSpec {
  tableName: 'github_repos' | 'protocol_summaries' | 'entity_domain_summaries';
  keyColumns: readonly string[];
  columns: readonly string[];
  businessTimeField: 'fetched_at';
}

const GITHUB_REPO_SPEC: EntityChildSpec = {
  tableName: 'github_repos',
  keyColumns: ['entity_id'],
  columns: [
    'entity_id', 'canonical', 'repo_url', 'owner', 'repo', 'purpose', 'protocols_json', 'has_network_port',
    'default_ports_json', 'language', 'summary_text', 'status', 'error', 'fetched_at', 'source', 'category',
    'deployment_json', 'tech_stack_json', 'hardware_json', 'license', 'homepage', 'vendor', 'stars',
    'last_active', 'keywords_json', 'confidence',
  ],
  businessTimeField: 'fetched_at',
};

const PROTOCOL_SUMMARY_SPEC: EntityChildSpec = {
  tableName: 'protocol_summaries',
  keyColumns: ['entity_id'],
  columns: [
    'entity_id', 'canonical', 'purpose', 'category', 'bands_json', 'uses_json', 'related_software_json',
    'summary_text', 'status', 'error', 'fetched_at',
  ],
  businessTimeField: 'fetched_at',
};

const ENTITY_DOMAIN_SUMMARY_SPEC: EntityChildSpec = {
  tableName: 'entity_domain_summaries',
  keyColumns: ['entity_id', 'domain_id'],
  columns: [
    'entity_id', 'domain_id', 'canonical', 'kind', 'purpose', 'summary_text', 'sources_json', 'model',
    'status', 'error', 'fetched_at',
  ],
  businessTimeField: 'fetched_at',
};

function entityChildKey(row: SqlRow, entityId: string, spec: EntityChildSpec): string {
  return spec.keyColumns.map((column) => String(column === 'entity_id' ? entityId : value(row, column) ?? '')).join(':');
}

function mergeEntityChild(
  ctx: PublishContext,
  sourceRow: SqlRow,
  targetId: string,
  spec: EntityChildSpec,
): MergeCounts {
  const out = counts();
  const db = ctx.targetDb;
  const sourceEntityId = String(value(sourceRow, 'entity_id') ?? targetId);
  const incoming: SqlRow = { ...sourceRow, entity_id: targetId };
  const where = spec.keyColumns.map((column) => `${column}=?`).join(' AND ');
  const keyValues = spec.keyColumns.map((column) => value(incoming, column));
  const existing = db.prepare(`SELECT * FROM ${spec.tableName} WHERE ${where}`).get(...keyValues) as SqlRow | undefined;
  const decision = decideTimestampedMerge(existing ?? null, incoming, spec.businessTimeField);
  const sourceKey = entityChildKey(sourceRow, sourceEntityId, spec);
  const targetKey = entityChildKey(incoming, targetId, spec);

  if (decision.action === 'conflict') {
    recordConflict(db, {
      sourceId: ctx.sourceId,
      tableName: spec.tableName,
      sourceKey,
      targetKey,
      conflictType: decision.reason,
      fieldSummary: summarizeForHistory(incoming),
      batchId: ctx.batchId,
      createdAt: now(),
    });
    out.conflicts++;
    return out;
  }

  const merged = existing ? mergeNonEmptyFields(existing, incoming) : incoming;
  const existingHash = existing ? stableContentHash(existing) : null;
  const mergedHash = stableContentHash(merged);
  if (existing && existingHash === mergedHash) {
    out.unchanged++;
  } else {
    const placeholders = spec.columns.map((column) => `@${column}`).join(',');
    const updateColumns = spec.columns.filter((column) => !spec.keyColumns.includes(column));
    const updates = updateColumns.map((column) => `${column}=excluded.${column}`).join(',');
    const params = Object.fromEntries(spec.columns.map((column) => [column, value(merged, column)]));
    db.prepare(
      `INSERT INTO ${spec.tableName} (${spec.columns.join(',')}) VALUES (${placeholders})
       ON CONFLICT(${spec.keyColumns.join(',')}) DO UPDATE SET ${updates}`,
    ).run(params);
    if (existing) {
      recordPublishedHistory(db, {
        tableName: spec.tableName,
        targetKey,
        oldContentHash: existingHash,
        newContentHash: mergedHash,
        oldSourceId: previousPublishedSource(db, spec.tableName, targetKey),
        newSourceId: ctx.sourceId,
        oldBusinessAt: value(existing, spec.businessTimeField) as string | null,
        newBusinessAt: value(incoming, spec.businessTimeField) as string | null,
        valueSummary: summarizeForHistory(existing),
        batchId: ctx.batchId,
        createdAt: now(),
      });
      out.updated++;
    } else {
      out.inserted++;
    }
  }

  recordPublishMap(db, {
    sourceId: ctx.sourceId,
    tableName: spec.tableName,
    sourceKey,
    targetKey,
    sourceUpdatedAt: value(sourceRow, spec.businessTimeField) as string | null,
    contentHash: stableContentHash(incoming),
    batchId: ctx.batchId,
    publishedAt: now(),
  });
  return out;
}

function pageSourceHash(page: SqlRow): string {
  return String(page.content_hash ?? stableContentHash(page.text ?? ''));
}

function writePage(db: SqliteDatabase, page: SqlRow): void {
  db.prepare(
    `INSERT INTO pages
      (url_hash, url, normalized_url, domain, final_url, status, skip_reason, http_status, content_type,
       raw_html_path, title, text, fetched_at, content_hash, fetch_count)
     VALUES (@url_hash, @url, @normalized_url, @domain, @final_url, 'ok', NULL, @http_status, @content_type,
             NULL, @title, @text, @fetched_at, @content_hash, COALESCE(@fetch_count, 1))
     ON CONFLICT(url_hash) DO UPDATE SET
       url=excluded.url,
       normalized_url=excluded.normalized_url,
       domain=COALESCE(excluded.domain, pages.domain),
       final_url=COALESCE(excluded.final_url, pages.final_url),
       status='ok',
       skip_reason=NULL,
       http_status=COALESCE(excluded.http_status, pages.http_status),
       content_type=COALESCE(excluded.content_type, pages.content_type),
       title=COALESCE(NULLIF(excluded.title,''), pages.title),
       text=excluded.text,
       fetched_at=excluded.fetched_at,
       content_hash=excluded.content_hash,
       fetch_count=MAX(COALESCE(pages.fetch_count, 1), COALESCE(excluded.fetch_count, 1))`,
  ).run({
    url_hash: value(page, 'url_hash'),
    url: value(page, 'url'),
    normalized_url: value(page, 'normalized_url') ?? value(page, 'url'),
    domain: value(page, 'domain'),
    final_url: value(page, 'final_url'),
    http_status: value(page, 'http_status'),
    content_type: value(page, 'content_type'),
    title: value(page, 'title'),
    text: value(page, 'text'),
    fetched_at: value(page, 'fetched_at') ?? now(),
    content_hash: value(page, 'content_hash') ?? pageSourceHash(page),
    fetch_count: value(page, 'fetch_count'),
  });
}

function writePageChildren(ctx: PublishContext, bundle: PageBundle): MergeCounts {
  const out = counts();
  const db = ctx.targetDb;
  const pageHash = String(bundle.page.url_hash);
  db.prepare('DELETE FROM links WHERE from_url_hash=?').run(pageHash);
  const link = db.prepare('INSERT OR IGNORE INTO links (from_url_hash,to_url,anchor,rel,weight) VALUES (?,?,?,?,?)');
  for (const item of bundle.links) link.run(pageHash, value(item, 'to_url'), value(item, 'anchor'), value(item, 'rel'), value(item, 'weight') ?? 0);
  for (const label of bundle.labels) {
    db.prepare(
      `INSERT INTO page_labels (url_hash,provider,is_asset,asset_type,is_discovery,discovery_type,role,entity_name,confidence,evidence,model,labeled_at,raw_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(url_hash,provider) DO UPDATE SET
         is_asset=excluded.is_asset, asset_type=COALESCE(NULLIF(excluded.asset_type,''),page_labels.asset_type),
         is_discovery=excluded.is_discovery, discovery_type=COALESCE(NULLIF(excluded.discovery_type,''),page_labels.discovery_type),
         role=COALESCE(NULLIF(excluded.role,''),page_labels.role), entity_name=COALESCE(NULLIF(excluded.entity_name,''),page_labels.entity_name),
         confidence=COALESCE(excluded.confidence,page_labels.confidence), evidence=COALESCE(NULLIF(excluded.evidence,''),page_labels.evidence),
         model=COALESCE(NULLIF(excluded.model,''),page_labels.model), labeled_at=COALESCE(excluded.labeled_at,page_labels.labeled_at), raw_json=COALESCE(NULLIF(excluded.raw_json,''),page_labels.raw_json)`,
    ).run(value(label, 'url_hash'), value(label, 'provider'), value(label, 'is_asset') ?? 0, value(label, 'asset_type'), value(label, 'is_discovery') ?? 0,
      value(label, 'discovery_type'), value(label, 'role'), value(label, 'entity_name'), value(label, 'confidence'), value(label, 'evidence'), value(label, 'model'), value(label, 'labeled_at'), value(label, 'raw_json'));
  }
  if (bundle.extraction) {
    const e = bundle.extraction;
    db.prepare(
      `INSERT INTO page_extractions (url_hash,page_class,relevance,summary,primary_topic,language,software_json,protocols_json,assets_json,aggregator_json,related_urls_json,keywords_json,extraction_confidence,model,extracted_at,primary_domain,domains_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(url_hash) DO UPDATE SET
         page_class=COALESCE(NULLIF(excluded.page_class,''),page_extractions.page_class), relevance=COALESCE(excluded.relevance,page_extractions.relevance),
         summary=COALESCE(NULLIF(excluded.summary,''),page_extractions.summary), primary_topic=COALESCE(NULLIF(excluded.primary_topic,''),page_extractions.primary_topic),
         language=COALESCE(NULLIF(excluded.language,''),page_extractions.language), software_json=COALESCE(NULLIF(excluded.software_json,''),page_extractions.software_json),
         protocols_json=COALESCE(NULLIF(excluded.protocols_json,''),page_extractions.protocols_json), assets_json=COALESCE(NULLIF(excluded.assets_json,''),page_extractions.assets_json),
         aggregator_json=COALESCE(NULLIF(excluded.aggregator_json,''),page_extractions.aggregator_json), related_urls_json=COALESCE(NULLIF(excluded.related_urls_json,''),page_extractions.related_urls_json),
         keywords_json=COALESCE(NULLIF(excluded.keywords_json,''),page_extractions.keywords_json), extraction_confidence=COALESCE(excluded.extraction_confidence,page_extractions.extraction_confidence),
         model=COALESCE(NULLIF(excluded.model,''),page_extractions.model), extracted_at=COALESCE(excluded.extracted_at,page_extractions.extracted_at), primary_domain=COALESCE(NULLIF(excluded.primary_domain,''),page_extractions.primary_domain), domains_json=COALESCE(NULLIF(excluded.domains_json,''),page_extractions.domains_json)`,
    ).run(value(e, 'url_hash'), value(e, 'page_class'), value(e, 'relevance'), value(e, 'summary'), value(e, 'primary_topic'), value(e, 'language'), value(e, 'software_json'), value(e, 'protocols_json'), value(e, 'assets_json'), value(e, 'aggregator_json'), value(e, 'related_urls_json'), value(e, 'keywords_json'), value(e, 'extraction_confidence'), value(e, 'model'), value(e, 'extracted_at'), value(e, 'primary_domain'), value(e, 'domains_json'));
  }
  if (bundle.aggregator) {
    const a = bundle.aggregator;
    db.prepare(
      `INSERT INTO aggregators (url_hash,url,domain,agg_type,lists_software,listed_endpoints,listed_count,evidence,domain_id,batch_id,first_seen,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(url_hash) DO UPDATE SET url=COALESCE(NULLIF(excluded.url,''),aggregators.url), domain=COALESCE(NULLIF(excluded.domain,''),aggregators.domain),
         agg_type=COALESCE(NULLIF(excluded.agg_type,''),aggregators.agg_type), lists_software=COALESCE(NULLIF(excluded.lists_software,''),aggregators.lists_software),
         listed_endpoints=COALESCE(NULLIF(excluded.listed_endpoints,''),aggregators.listed_endpoints), listed_count=MAX(aggregators.listed_count,excluded.listed_count),
         evidence=COALESCE(NULLIF(excluded.evidence,''),aggregators.evidence), domain_id=COALESCE(NULLIF(excluded.domain_id,''),aggregators.domain_id), batch_id=COALESCE(excluded.batch_id,aggregators.batch_id), updated_at=COALESCE(excluded.updated_at,aggregators.updated_at)`,
    ).run(value(a, 'url_hash'), value(a, 'url'), value(a, 'domain'), value(a, 'agg_type'), value(a, 'lists_software'), value(a, 'listed_endpoints'), value(a, 'listed_count') ?? 0, value(a, 'evidence'), value(a, 'domain_id'), value(a, 'batch_id'), value(a, 'first_seen') ?? now(), value(a, 'updated_at') ?? now());
  }
  if (bundle.aggregatorSummary) {
    const s = bundle.aggregatorSummary;
    db.prepare(
      `INSERT INTO aggregator_summaries (url_hash,url,domain,purpose,agg_type,lists_software_json,coverage_json,summary_text,status,error,fetched_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(url_hash) DO UPDATE SET purpose=COALESCE(NULLIF(excluded.purpose,''),aggregator_summaries.purpose), summary_text=COALESCE(NULLIF(excluded.summary_text,''),aggregator_summaries.summary_text), status=COALESCE(NULLIF(excluded.status,''),aggregator_summaries.status), error=COALESCE(NULLIF(excluded.error,''),aggregator_summaries.error), fetched_at=COALESCE(excluded.fetched_at,aggregator_summaries.fetched_at)`,
    ).run(value(s, 'url_hash'), value(s, 'url'), value(s, 'domain'), value(s, 'purpose'), value(s, 'agg_type'), value(s, 'lists_software_json'), value(s, 'coverage_json'), value(s, 'summary_text'), value(s, 'status'), value(s, 'error'), value(s, 'fetched_at'));
  }
  return out;
}

function mergeEntityRow(ctx: PublishContext, sourceEntity: SqlRow): { targetId: string; counts: MergeCounts } {
  const out = counts();
  const mapped = resolveTargetEntity(ctx, sourceEntity);
  const targetId = mapped.targetEntityId;
  const existing = ctx.targetDb.prepare('SELECT * FROM entities WHERE entity_id=?').get(targetId) as SqlRow | undefined;
  if (!existing) {
    ctx.targetDb.prepare(
      `INSERT INTO entities (entity_id,canonical,kind,layer,category,canonical_norm,norm_len,aliases,description,purpose,homepage,vendor_or_org,repo_url,license,lang,favicon_hash,first_batch_id,instance_count,mention_count,needs_review,first_seen_page,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(targetId, value(sourceEntity, 'canonical') ?? targetId, value(sourceEntity, 'kind') ?? 'unknown', value(sourceEntity, 'layer'), value(sourceEntity, 'category'), value(sourceEntity, 'canonical_norm'), value(sourceEntity, 'norm_len'), value(sourceEntity, 'aliases'), value(sourceEntity, 'description'), value(sourceEntity, 'purpose'), value(sourceEntity, 'homepage'), value(sourceEntity, 'vendor_or_org'), value(sourceEntity, 'repo_url'), value(sourceEntity, 'license'), value(sourceEntity, 'lang'), value(sourceEntity, 'favicon_hash'), value(sourceEntity, 'first_batch_id'), value(sourceEntity, 'instance_count') ?? 0, value(sourceEntity, 'mention_count') ?? 0, value(sourceEntity, 'needs_review') ?? 0, value(sourceEntity, 'first_seen_page'), value(sourceEntity, 'updated_at'));
    out.inserted++;
  } else {
    const merged = mergeNonEmptyFields(existing, sourceEntity);
    ctx.targetDb.prepare(
      `UPDATE entities SET canonical=?,kind=?,layer=?,category=?,canonical_norm=?,norm_len=?,aliases=?,description=?,purpose=?,homepage=?,vendor_or_org=?,repo_url=?,license=?,lang=?,favicon_hash=?,first_batch_id=?,instance_count=MAX(instance_count,?),mention_count=MAX(mention_count,?),needs_review=?,first_seen_page=?,updated_at=COALESCE(?,updated_at) WHERE entity_id=?`,
    ).run(merged.canonical, merged.kind, merged.layer, merged.category, merged.canonical_norm, merged.norm_len, merged.aliases, merged.description, merged.purpose, merged.homepage, merged.vendor_or_org, merged.repo_url, merged.license, merged.lang, merged.favicon_hash, merged.first_batch_id, merged.instance_count ?? 0, merged.mention_count ?? 0, merged.needs_review ?? 0, merged.first_seen_page, merged.updated_at, targetId);
    out.updated++;
  }
  recordEntityMap(ctx, sourceEntity, targetId);
  recordEntitySource(ctx, sourceEntity, targetId, stableContentHash(sourceEntity));
  return { targetId, counts: out };
}

function mergeEntityChildren(ctx: PublishContext, bundle: EntityBundle, targetId: string): MergeCounts {
  const out = counts();
  const db = ctx.targetDb;
  for (const alias of bundle.aliases) {
    const aliasNorm = String(value(alias, 'alias_norm') ?? '').trim();
    if (!aliasNorm) continue;
    const existing = db.prepare('SELECT entity_id FROM entity_aliases WHERE alias_norm=?').get(aliasNorm) as { entity_id: string } | undefined;
    if (existing && existing.entity_id !== targetId) {
      reportIdentityConflict(ctx, 'entity_aliases', aliasNorm, existing.entity_id, JSON.stringify({ targetId }));
      out.conflicts++;
      continue;
    }
    db.prepare('INSERT OR IGNORE INTO entity_aliases(alias_norm,entity_id) VALUES(?,?)').run(aliasNorm, targetId);
    if (!existing) out.inserted++;
  }
  for (const link of bundle.pageEntities) {
    const page = db.prepare('SELECT 1 FROM pages WHERE url_hash=?').get(value(link, 'url_hash'));
    if (!page) { out.skipped++; continue; }
    const result = db.prepare('INSERT OR IGNORE INTO page_entities(url_hash,entity_id,kind,role_in_page,confidence) VALUES(?,?,?,?,?)').run(value(link, 'url_hash'), targetId, value(link, 'kind'), value(link, 'role_in_page'), value(link, 'confidence'));
    if (result.changes) out.inserted++;
  }
  for (const relation of bundle.domains) {
    const result = db.prepare('INSERT OR IGNORE INTO entity_domains(entity_id,domain_id,confidence,source,first_seen) VALUES(?,?,?,?,?)').run(targetId, value(relation, 'domain_id'), value(relation, 'confidence'), value(relation, 'source'), value(relation, 'first_seen'));
    if (result.changes) out.inserted++;
  }
  for (const instance of bundle.instances) {
    const existing = findTargetInstance(ctx, instance);
    const targetInstanceId = String(existing?.instance_id ?? value(instance, 'instance_id') ?? `published-${targetId}-${out.inserted}`);
    const before = existing ? { ...existing } : null;
    db.prepare(
      `INSERT INTO asset_instances (instance_id,entity_id,software,url,host,port,ip,version,operator,location,lat,lon,freq_bands,access,online_status,fp_title,fp_favicon,fp_server,fp_path,source,domain_id,batch_id,first_seen,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(instance_id) DO UPDATE SET entity_id=excluded.entity_id,software=COALESCE(NULLIF(excluded.software,''),asset_instances.software),url=COALESCE(NULLIF(excluded.url,''),asset_instances.url),host=COALESCE(NULLIF(excluded.host,''),asset_instances.host),port=COALESCE(excluded.port,asset_instances.port),ip=COALESCE(NULLIF(excluded.ip,''),asset_instances.ip),version=COALESCE(NULLIF(excluded.version,''),asset_instances.version),operator=COALESCE(NULLIF(excluded.operator,''),asset_instances.operator),location=COALESCE(NULLIF(excluded.location,''),asset_instances.location),lat=COALESCE(excluded.lat,asset_instances.lat),lon=COALESCE(excluded.lon,asset_instances.lon),freq_bands=COALESCE(NULLIF(excluded.freq_bands,''),asset_instances.freq_bands),access=COALESCE(NULLIF(excluded.access,''),asset_instances.access),online_status=COALESCE(NULLIF(excluded.online_status,''),asset_instances.online_status),fp_title=COALESCE(NULLIF(excluded.fp_title,''),asset_instances.fp_title),fp_favicon=COALESCE(NULLIF(excluded.fp_favicon,''),asset_instances.fp_favicon),fp_server=COALESCE(NULLIF(excluded.fp_server,''),asset_instances.fp_server),fp_path=COALESCE(NULLIF(excluded.fp_path,''),asset_instances.fp_path),source=COALESCE(NULLIF(excluded.source,''),asset_instances.source),domain_id=COALESCE(NULLIF(excluded.domain_id,''),asset_instances.domain_id),batch_id=COALESCE(excluded.batch_id,asset_instances.batch_id),updated_at=COALESCE(excluded.updated_at,asset_instances.updated_at)`,
    ).run(targetInstanceId, targetId, value(instance, 'software'), value(instance, 'url'), value(instance, 'host'), value(instance, 'port'), value(instance, 'ip'), value(instance, 'version'), value(instance, 'operator'), value(instance, 'location'), value(instance, 'lat'), value(instance, 'lon'), value(instance, 'freq_bands'), value(instance, 'access'), value(instance, 'online_status'), value(instance, 'fp_title'), value(instance, 'fp_favicon'), value(instance, 'fp_server'), value(instance, 'fp_path'), value(instance, 'source'), value(instance, 'domain_id'), value(instance, 'batch_id'), value(instance, 'first_seen') ?? now(), value(instance, 'updated_at') ?? now());
    if (before) out.updated++; else out.inserted++;
    recordPublishMap(db, { sourceId: ctx.sourceId, tableName: 'asset_instances', sourceKey: String(value(instance, 'instance_id') ?? targetInstanceId), targetKey: targetInstanceId, sourceUpdatedAt: value(instance, 'updated_at') as string | null, contentHash: instanceContentHash(instance), batchId: ctx.batchId, publishedAt: now() });
  }
  if (bundle.githubRepo) add(out, mergeEntityChild(ctx, bundle.githubRepo, targetId, GITHUB_REPO_SPEC));
  if (bundle.protocolSummary) add(out, mergeEntityChild(ctx, bundle.protocolSummary, targetId, PROTOCOL_SUMMARY_SPEC));
  for (const summary of bundle.domainSummaries) {
    add(out, mergeEntityChild(ctx, summary, targetId, ENTITY_DOMAIN_SUMMARY_SPEC));
  }
  return out;
}

function mergeEntityBundleInTransaction(ctx: PublishContext, bundle: EntityBundle): MergeCounts {
  const merged = mergeEntityRow(ctx, bundle.entity);
  return add(merged.counts, mergeEntityChildren(ctx, bundle, merged.targetId));
}

export function mergeEntityBundle(ctx: PublishContext, bundle: EntityBundle): MergeCounts {
  if (ctx.targetDb.inTransaction) return mergeEntityBundleInTransaction(ctx, bundle);
  const tx = ctx.targetDb.transaction((item: EntityBundle) => mergeEntityBundleInTransaction(ctx, item));
  return tx(bundle);
}

export function mergePageBundle(ctx: PublishContext, bundle: PageBundle): MergeCounts {
  const tx = ctx.targetDb.transaction((item: PageBundle) => {
    const out = counts();
    const existing = ctx.targetDb.prepare('SELECT * FROM pages WHERE url_hash=?').get(value(item.page, 'url_hash')) as SqlRow | undefined;
    const decision = decidePageMerge(existing ?? null, item.page);
    if (decision.action === 'skip') { out.skipped++; return out; }
    if (decision.action === 'conflict') {
      recordConflict(ctx.targetDb, { sourceId: ctx.sourceId, tableName: 'pages', sourceKey: String(value(item.page, 'url_hash')), targetKey: String(value(item.page, 'url_hash')), conflictType: decision.reason, fieldSummary: summarizeForHistory(item.page), batchId: ctx.batchId, createdAt: now() });
      out.conflicts++;
      return out;
    }
    if (decision.action === 'unchanged') out.unchanged++; else if (decision.action === 'insert') out.inserted++; else out.updated++;
    if (decision.action !== 'unchanged') {
      writePage(ctx.targetDb, item.page);
      if (existing) {
        const targetKey = String(value(item.page, 'url_hash'));
        recordPublishedHistory(ctx.targetDb, { tableName: 'pages', targetKey, oldContentHash: existing.content_hash as string | null, newContentHash: pageSourceHash(item.page), oldSourceId: previousPublishedSource(ctx.targetDb, 'pages', targetKey), newSourceId: ctx.sourceId, oldBusinessAt: existing.fetched_at as string | null, newBusinessAt: value(item.page, 'fetched_at') as string | null, valueSummary: summarizeForHistory(existing), batchId: ctx.batchId, createdAt: now() });
      }
    } else {
      writePage(ctx.targetDb, item.page);
    }
    recordPublishMap(ctx.targetDb, { sourceId: ctx.sourceId, tableName: 'pages', sourceKey: String(value(item.page, 'url_hash')), targetKey: String(value(item.page, 'url_hash')), sourceUpdatedAt: value(item.page, 'fetched_at') as string | null, contentHash: pageSourceHash(item.page), batchId: ctx.batchId, publishedAt: now() });
    add(out, writePageChildren(ctx, item));
    for (const relation of item.pageEntities) {
      const sourceEntity = readEntityBundle(ctx.sourceDb, String(value(relation, 'entity_id')));
      if (!sourceEntity) { out.skipped++; continue; }
      add(out, mergeEntityBundleInTransaction(ctx, sourceEntity));
      const targetEntity = ctx.targetDb.prepare('SELECT target_entity_id AS targetId FROM publish_entity_map WHERE source_id=? AND source_entity_id=?').get(ctx.sourceId, value(relation, 'entity_id')) as { targetId: string } | undefined;
      if (targetEntity) ctx.targetDb.prepare('INSERT OR REPLACE INTO page_entities(url_hash,entity_id,kind,role_in_page,confidence) VALUES(?,?,?,?,?)').run(value(relation, 'url_hash'), targetEntity.targetId, value(relation, 'kind'), value(relation, 'role_in_page'), value(relation, 'confidence'));
    }
    return out;
  });
  return tx(bundle);
}

export function mergeReferenceBundle(ctx: PublishContext, bundle: ReferenceBundle): MergeCounts {
  const out = counts();
  for (const domain of bundle.domains) {
    const result = ctx.targetDb.prepare(`INSERT INTO domains(domain_id,name_zh,name_en,parent_id,description,keywords_json,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(domain_id) DO UPDATE SET name_zh=COALESCE(NULLIF(excluded.name_zh,''),domains.name_zh),name_en=COALESCE(NULLIF(excluded.name_en,''),domains.name_en),parent_id=COALESCE(NULLIF(excluded.parent_id,''),domains.parent_id),description=COALESCE(NULLIF(excluded.description,''),domains.description),keywords_json=COALESCE(NULLIF(excluded.keywords_json,''),domains.keywords_json)`).run(value(domain, 'domain_id'), value(domain, 'name_zh'), value(domain, 'name_en'), value(domain, 'parent_id'), value(domain, 'description'), value(domain, 'keywords_json'), value(domain, 'created_at') ?? now());
    if (result.changes) out.updated++;
  }
  for (const category of bundle.categories) {
    const result = ctx.targetDb.prepare(`INSERT INTO categories(kind,domain_id,category_slug,name_zh) VALUES(?,?,?,?) ON CONFLICT(kind,domain_id,category_slug) DO UPDATE SET name_zh=COALESCE(NULLIF(excluded.name_zh,''),categories.name_zh)`).run(value(category, 'kind'), value(category, 'domain_id'), value(category, 'category_slug'), value(category, 'name_zh'));
    if (result.changes) out.updated++;
  }
  for (const label of bundle.domainLabels) {
    ctx.targetDb.prepare(`INSERT INTO domain_labels(domain,provider,pages,is_asset,asset_types,is_discovery,discovery_types,role_types,entity_names,avg_confidence,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(domain,provider) DO UPDATE SET pages=COALESCE(excluded.pages,domain_labels.pages),is_asset=COALESCE(excluded.is_asset,domain_labels.is_asset),asset_types=COALESCE(NULLIF(excluded.asset_types,''),domain_labels.asset_types),is_discovery=COALESCE(excluded.is_discovery,domain_labels.is_discovery),discovery_types=COALESCE(NULLIF(excluded.discovery_types,''),domain_labels.discovery_types),role_types=COALESCE(NULLIF(excluded.role_types,''),domain_labels.role_types),entity_names=COALESCE(NULLIF(excluded.entity_names,''),domain_labels.entity_names),avg_confidence=COALESCE(excluded.avg_confidence,domain_labels.avg_confidence),updated_at=COALESCE(excluded.updated_at,domain_labels.updated_at)`).run(value(label, 'domain'), value(label, 'provider'), value(label, 'pages'), value(label, 'is_asset'), value(label, 'asset_types'), value(label, 'is_discovery'), value(label, 'discovery_types'), value(label, 'role_types'), value(label, 'entity_names'), value(label, 'avg_confidence'), value(label, 'updated_at') ?? now());
    out.updated++;
  }
  return out;
}

export function mergeRunSnapshot(ctx: PublishContext, snapshot: RunSnapshot): MergeCounts {
  const out = counts();
  ctx.targetDb.prepare(`INSERT INTO published_run_snapshots(source_id,run_id,captured_at,status,queued,fetching,done,skipped,blocked,failed,processed,inflight,llm_usd,serper_calls,last_event_at,report_json,batch_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.sourceId, snapshot.run_id, now(), snapshot.status, 0, 0, 0, 0, 0, 0, 0, 0, snapshot.llm_usd, snapshot.serper_calls, snapshot.updated_at ?? snapshot.finished_at ?? snapshot.started_at, snapshot.report_json, ctx.batchId);
  out.inserted++;
  return out;
}
