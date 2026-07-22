import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { AppError, isAppError } from '../../domain/errors.js';
import type { SqliteConnection } from './connection.js';
import { migrateDatabase } from './migrator.js';
import { SqliteRelationRepository } from './repositories/relation-repository.js';

const LEGACY_EPOCH = '1970-01-01T00:00:00.000Z';
const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const REQUIRED_LEGACY_TABLES = [
  'pages',
  'links',
  'page_labels',
  'entities',
  'entity_aliases',
  'asset_instances',
  'edges',
] as const;

type LegacyRow = Readonly<Record<string, unknown>>;

interface LegacyData {
  readonly pages: readonly LegacyRow[];
  readonly links: readonly LegacyRow[];
  readonly pageLabels: readonly LegacyRow[];
  readonly entities: readonly LegacyRow[];
  readonly entityAliases: readonly LegacyRow[];
  readonly instances: readonly LegacyRow[];
  readonly relations: readonly LegacyRow[];
}

interface PageMapping {
  readonly urlHash: string;
  readonly url: string;
  readonly resourceId: string;
  readonly artifactId: string;
  readonly documentId: string;
  readonly fetchedAt: string;
}

export interface LegacySourceCounts {
  readonly pages: number;
  readonly links: number;
  readonly pageLabels: number;
  readonly entities: number;
  readonly entityAliases: number;
  readonly instances: number;
  readonly relations: number;
}

export interface LegacyMappedCounts {
  readonly resources: number;
  readonly artifacts: number;
  readonly documents: number;
  readonly documentLinks: number;
  readonly documentLabels: number;
  readonly entities: number;
  readonly entityAliases: number;
  readonly instances: number;
  readonly relations: number;
  readonly placeholderEntities: number;
}

export interface LegacyMigrationReport {
  readonly version: 1;
  readonly snapshotPath: string;
  readonly sourceCounts: LegacySourceCounts;
  readonly mappedCounts: LegacyMappedCounts;
  readonly unmapped: {
    readonly links: readonly string[];
    readonly pageLabels: readonly string[];
    readonly entityAliases: readonly string[];
  };
}

export interface LegacyMappingDescription {
  readonly name:
    | 'page-resource-url'
    | 'page-artifact-id'
    | 'page-document-id'
    | 'page-label'
    | 'entity-id'
    | 'instance-id'
    | 'relation-key';
  readonly source: string;
  readonly target: string;
  readonly strategy: string;
}

export interface LegacyMappingComparison extends LegacyMappingDescription {
  readonly sourceCount: number;
  readonly targetCount: number;
  readonly missingKeys: readonly string[];
  readonly mismatchedKeys: readonly string[];
  readonly unexpectedKeys: readonly string[];
}

export interface LegacyDatabaseComparison {
  readonly version: 1;
  readonly equal: boolean;
  readonly mappings: readonly LegacyMappingComparison[];
}

export const LEGACY_MAPPING_DESCRIPTIONS: readonly LegacyMappingDescription[] = Object.freeze([
  Object.freeze({
    name: 'page-resource-url' as const,
    source: 'pages.url_hash + pages.url',
    target: 'resources.resource_id + resources.locator_json.url',
    strategy: 'url_hash 确定性生成 resource_id，URL 原值进入 locator',
  }),
  Object.freeze({
    name: 'page-artifact-id' as const,
    source: 'pages.url_hash + pages.content_hash',
    target: 'artifacts.artifact_id + artifacts.content_hash',
    strategy: 'url_hash 确定性生成 artifact_id，Legacy 内容信息生成迁移制品 hash',
  }),
  Object.freeze({
    name: 'page-document-id' as const,
    source: 'pages.url_hash + pages.text',
    target: 'documents.document_id + documents.text_storage_ref',
    strategy: '正文只保存 hash、长度和 legacy-a 逻辑 storage ref',
  }),
  Object.freeze({
    name: 'page-label' as const,
    source: 'page_labels(url_hash, provider)',
    target: 'document_labels(document_id, classifier_name)',
    strategy: '每个 Legacy provider 行映射为一个 page-classification label',
  }),
  Object.freeze({
    name: 'entity-id' as const,
    source: 'entities.entity_id',
    target: 'entities.entity_id',
    strategy: '保留 Legacy entity_id，其他字段进入类型化列或 metadata',
  }),
  Object.freeze({
    name: 'instance-id' as const,
    source: 'asset_instances.instance_id',
    target: 'entity_instances.instance_id',
    strategy: '保留 Legacy instance_id；缺失 entity 时建立显式 placeholder',
  }),
  Object.freeze({
    name: 'relation-key' as const,
    source: 'edges(src_kind, src_id, rel, dst_kind, dst_id, source)',
    target: 'relation_assertions(producer_key, subject_key, predicate, object_key)',
    strategy: '节点 kind 与 ID 组合成稳定 key，Legacy source 转为 producer',
  }),
]);

function legacyError(code: string, message: string, cause?: unknown): never {
  throw new AppError({ code, message, retryable: false, cause });
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function prefixedSha256(value: string): string {
  return `sha256:${sha256(value)}`;
}

function deterministicId(prefix: 'resource_' | 'artifact_' | 'document_', value: string): string {
  const bytes = createHash('sha256').update(value, 'utf8').digest().subarray(0, 16);
  let numeric = BigInt(`0x${bytes.toString('hex')}`);
  let encoded = '';
  for (let index = 0; index < 26; index++) {
    encoded = CROCKFORD_BASE32[Number(numeric & 31n)] + encoded;
    numeric >>= 5n;
  }
  return `${prefix}${encoded}`;
}

export function legacyPageIds(urlHash: string): Readonly<{
  resourceId: string;
  artifactId: string;
  documentId: string;
}> {
  if (!urlHash.trim()) legacyError('LEGACY_ROW_INVALID', 'pages.url_hash 不能为空');
  return Object.freeze({
    resourceId: deterministicId('resource_', `legacy-a:resource:${urlHash}`),
    artifactId: deterministicId('artifact_', `legacy-a:artifact:${urlHash}`),
    documentId: deterministicId('document_', `legacy-a:document:${urlHash}`),
  });
}

export function legacyRelationProducerKey(source: unknown): string {
  const normalized = nullableText(source) ?? 'unknown';
  if (normalized.length <= 512) return `legacy-a:${normalized}`;
  return `legacy-a:sha256:${sha256(normalized)}`;
}

export function legacyRelationNodeKey(kind: unknown, id: unknown): string {
  const normalizedKind = requiredText({ kind }, 'kind', 'edges');
  const normalizedId = requiredText({ id }, 'id', 'edges');
  return `${normalizedKind}:${normalizedId}`;
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.trim() ? text : null;
}

function requiredText(row: LegacyRow, key: string, table: string): string {
  const value = nullableText(row[key]);
  if (value === null) legacyError('LEGACY_ROW_INVALID', `${table}.${key} 不能为空`);
  return value;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'bigint' ? Number(value) : Number(value);
  return Number.isFinite(number) ? number : null;
}

function integerOrNull(value: unknown): number | null {
  const number = nullableNumber(value);
  return number === null || !Number.isSafeInteger(number) ? null : number;
}

function confidence(value: unknown, fallback: number): number {
  const number = nullableNumber(value);
  return number === null ? fallback : Math.min(1, Math.max(0, number));
}

function legacyBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value) !== 0;
  return ['1', 'true', 'yes'].includes(String(value).toLowerCase());
}

function normalizeInstant(value: unknown, fallback = LEGACY_EPOCH): string {
  const text = nullableText(value);
  if (text !== null) {
    const milliseconds = Date.parse(text);
    if (Number.isFinite(milliseconds)) return new Date(milliseconds).toISOString();
  }
  return fallback;
}

function stringArray(value: unknown): readonly string[] {
  const text = nullableText(value);
  if (text === null) return Object.freeze([]);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return Object.freeze([]);
    return Object.freeze(
      [...new Set(parsed.map((entry) => nullableText(entry)).filter((entry): entry is string => entry !== null))],
    );
  } catch {
    return Object.freeze([]);
  }
}

function tableExists(database: InstanceType<typeof Database>, table: string): boolean {
  const row = database
    .prepare<[string], { count: number }>(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(table);
  return row?.count === 1;
}

function loadLegacyData(database: InstanceType<typeof Database>): LegacyData {
  const missing = REQUIRED_LEGACY_TABLES.filter((table) => !tableExists(database, table));
  if (missing.length > 0) {
    legacyError('LEGACY_SCHEMA_UNSUPPORTED', `Legacy 数据库缺少核心表: ${missing.join(', ')}`);
  }
  const rows = (table: (typeof REQUIRED_LEGACY_TABLES)[number]): readonly LegacyRow[] =>
    database.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as LegacyRow[];
  return Object.freeze({
    pages: Object.freeze(rows('pages')),
    links: Object.freeze(rows('links')),
    pageLabels: Object.freeze(rows('page_labels')),
    entities: Object.freeze(rows('entities')),
    entityAliases: Object.freeze(rows('entity_aliases')),
    instances: Object.freeze(rows('asset_instances')),
    relations: Object.freeze(rows('edges')),
  });
}

function sourceCounts(data: LegacyData): LegacySourceCounts {
  return Object.freeze({
    pages: data.pages.length,
    links: data.links.length,
    pageLabels: data.pageLabels.length,
    entities: data.entities.length,
    entityAliases: data.entityAliases.length,
    instances: data.instances.length,
    relations: data.relations.length,
  });
}

async function backupLegacyDatabase(sourcePath: string, snapshotPath: string): Promise<void> {
  if (!sourcePath.trim() || !snapshotPath.trim()) {
    legacyError('LEGACY_BACKUP_PATH_INVALID', '源数据库和快照路径不能为空');
  }
  const source = resolve(sourcePath);
  const destination = resolve(snapshotPath);
  if (source === destination) legacyError('LEGACY_BACKUP_PATH_INVALID', '源数据库与快照路径不能相同');
  if (existsSync(destination)) {
    legacyError('LEGACY_BACKUP_EXISTS', `Legacy 快照已存在: ${snapshotPath}`);
  }
  mkdirSync(dirname(destination), { recursive: true });

  let database: InstanceType<typeof Database> | undefined;
  try {
    database = new Database(source, { readonly: true, fileMustExist: true });
    database.pragma('query_only = ON');
    await database.backup(destination, { progress: () => 100 });
  } catch (cause) {
    if (isAppError(cause)) throw cause;
    legacyError('LEGACY_BACKUP_FAILED', '无法创建 Legacy SQLite online backup', cause);
  } finally {
    if (database?.open) database.close();
  }

  const snapshot = new Database(destination, { readonly: true, fileMustExist: true });
  try {
    if (snapshot.pragma('integrity_check', { simple: true }) !== 'ok') {
      legacyError('LEGACY_BACKUP_INVALID', 'Legacy SQLite 快照完整性检查失败');
    }
  } finally {
    snapshot.close();
  }
}

function groupLinks(
  data: LegacyData,
  pageHashes: ReadonlySet<string>,
): Readonly<{
  linksByPage: ReadonlyMap<string, readonly string[]>;
  mappedCount: number;
  unmapped: readonly string[];
}> {
  const grouped = new Map<string, Set<string>>();
  const unmapped: string[] = [];
  let mappedCount = 0;
  for (const row of data.links) {
    const fromHash = requiredText(row, 'from_url_hash', 'links');
    const toUrl = requiredText(row, 'to_url', 'links');
    if (!pageHashes.has(fromHash)) {
      unmapped.push(JSON.stringify([fromHash, toUrl]));
      continue;
    }
    const urls = grouped.get(fromHash) ?? new Set<string>();
    if (!urls.has(toUrl)) mappedCount++;
    urls.add(toUrl);
    grouped.set(fromHash, urls);
  }
  return Object.freeze({
    linksByPage: new Map(
      [...grouped.entries()].map(([key, values]) => [key, Object.freeze([...values].sort())]),
    ),
    mappedCount,
    unmapped: Object.freeze(unmapped.sort()),
  });
}

function insertPages(
  target: SqliteConnection,
  data: LegacyData,
): Readonly<{
  pages: ReadonlyMap<string, PageMapping>;
  documentsByUrl: ReadonlyMap<string, string>;
  mappedLinks: number;
  unmappedLinks: readonly string[];
}> {
  const pageHashes = new Set(data.pages.map((row) => requiredText(row, 'url_hash', 'pages')));
  const groupedLinks = groupLinks(data, pageHashes);
  const insertResource = target.prepare<
    [string, string, string, string, string, string, string]
  >(
    `INSERT INTO resources (
       resource_id, kind, canonical_key, locator_json, discovered_at,
       metadata_json, created_at, updated_at
     ) VALUES (?, 'url', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(resource_id) DO UPDATE SET
       canonical_key = excluded.canonical_key,
       locator_json = excluded.locator_json,
       discovered_at = excluded.discovered_at,
       metadata_json = excluded.metadata_json,
       updated_at = excluded.updated_at`,
  );
  const insertSource = target.prepare<[string, string, string, string, string]>(
    `INSERT INTO resource_sources (
       resource_id, source_kind, source_key, first_seen_at, last_seen_at
     ) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(resource_id, source_kind, source_key) DO UPDATE SET
       first_seen_at = MIN(resource_sources.first_seen_at, excluded.first_seen_at),
       last_seen_at = MAX(resource_sources.last_seen_at, excluded.last_seen_at)`,
  );
  const findArtifact = target.prepare<
    [string],
    {
      resource_id: string;
      content_hash: string;
      media_type: string;
      byte_length: number;
      storage_key: string;
      collected_at: string;
      metadata_json: string;
    }
  >('SELECT * FROM artifacts WHERE artifact_id = ?');
  const insertArtifact = target.prepare<
    [string, string, string, string, number, string, string, string, string]
  >(
    `INSERT INTO artifacts (
       artifact_id, resource_id, content_hash, media_type, byte_length,
       storage_key, collected_at, metadata_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const findDocument = target.prepare<
    [string],
    {
      artifact_id: string;
      parser_name: string;
      parser_version: string;
      title: string | null;
      text_storage_ref: string;
      text_hash: string;
      text_byte_length: number;
      links_json: string;
      media_type: string;
      language: string | null;
      metadata_json: string;
      created_at: string;
    }
  >('SELECT * FROM documents WHERE document_id = ?');
  const insertDocument = target.prepare<
    [string, string, string, string, string | null, string, string, number, string, string, string | null, string, string]
  >(
    `INSERT INTO documents (
       document_id, artifact_id, parser_name, parser_version, title,
       text_storage_ref, text_hash, text_byte_length, links_json,
       media_type, language, metadata_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const pages = new Map<string, PageMapping>();
  const documentsByUrl = new Map<string, string>();
  for (const row of data.pages) {
    const urlHash = requiredText(row, 'url_hash', 'pages');
    const url = requiredText(row, 'url', 'pages');
    const canonicalKey = nullableText(row.normalized_url) ?? url;
    const fetchedAt = normalizeInstant(row.fetched_at);
    const ids = legacyPageIds(urlHash);
    const text = nullableText(row.text) ?? '';
    const textHash = prefixedSha256(text);
    const rawHtmlPath = nullableText(row.raw_html_path);
    const mediaType = nullableText(row.content_type) ?? 'text/html';
    const artifactHash = prefixedSha256(
      ['legacy-a-artifact-v1', urlHash, nullableText(row.content_hash) ?? '', textHash, rawHtmlPath ?? ''].join('\0'),
    );
    const resourceMetadata = JSON.stringify({
      legacy: { table: 'pages', urlHash },
      domain: nullableText(row.domain),
      finalUrl: nullableText(row.final_url),
      status: nullableText(row.status),
      skipReason: nullableText(row.skip_reason),
      httpStatus: integerOrNull(row.http_status),
      fetchCount: integerOrNull(row.fetch_count),
    });
    insertResource.run(
      ids.resourceId,
      canonicalKey,
      JSON.stringify({ url }),
      fetchedAt,
      resourceMetadata,
      fetchedAt,
      fetchedAt,
    );
    insertSource.run(ids.resourceId, 'legacy-a', `pages:${urlHash}`, fetchedAt, fetchedAt);

    const artifactMetadata = JSON.stringify({
      legacy: { table: 'pages', urlHash, contentHash: nullableText(row.content_hash) },
      byteLengthBasis: 'document-text',
    });
    const storageKey = rawHtmlPath ?? `legacy-a://pages/${encodeURIComponent(urlHash)}/artifact`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    const existingArtifact = findArtifact.get(ids.artifactId);
    if (existingArtifact) {
      const sameArtifact =
        existingArtifact.resource_id === ids.resourceId &&
        existingArtifact.content_hash === artifactHash &&
        existingArtifact.media_type === mediaType &&
        existingArtifact.byte_length === byteLength &&
        existingArtifact.storage_key === storageKey &&
        existingArtifact.collected_at === fetchedAt &&
        existingArtifact.metadata_json === artifactMetadata;
      if (!sameArtifact) {
        legacyError('LEGACY_IMMUTABLE_CONFLICT', `Legacy artifact 映射发生变化: ${urlHash}`);
      }
    } else {
      insertArtifact.run(
        ids.artifactId,
        ids.resourceId,
        artifactHash,
        mediaType,
        byteLength,
        storageKey,
        fetchedAt,
        artifactMetadata,
        fetchedAt,
      );
    }

    const documentMetadata = JSON.stringify({ legacy: { table: 'pages', urlHash } });
    const textStorageRef = `legacy-a://pages/${encodeURIComponent(urlHash)}/text`;
    const linksJson = JSON.stringify(groupedLinks.linksByPage.get(urlHash) ?? []);
    const title = nullableText(row.title);
    const existingDocument = findDocument.get(ids.documentId);
    if (existingDocument) {
      const sameDocument =
        existingDocument.artifact_id === ids.artifactId &&
        existingDocument.parser_name === 'legacy-a' &&
        existingDocument.parser_version === '1' &&
        existingDocument.title === title &&
        existingDocument.text_storage_ref === textStorageRef &&
        existingDocument.text_hash === textHash &&
        existingDocument.text_byte_length === byteLength &&
        existingDocument.links_json === linksJson &&
        existingDocument.media_type === mediaType &&
        existingDocument.language === null &&
        existingDocument.metadata_json === documentMetadata &&
        existingDocument.created_at === fetchedAt;
      if (!sameDocument) {
        legacyError('LEGACY_IMMUTABLE_CONFLICT', `Legacy document 映射发生变化: ${urlHash}`);
      }
    } else {
      insertDocument.run(
        ids.documentId,
        ids.artifactId,
        'legacy-a',
        '1',
        title,
        textStorageRef,
        textHash,
        byteLength,
        linksJson,
        mediaType,
        null,
        documentMetadata,
        fetchedAt,
      );
    }

    const mapping = Object.freeze({
      urlHash,
      url,
      resourceId: ids.resourceId,
      artifactId: ids.artifactId,
      documentId: ids.documentId,
      fetchedAt,
    });
    pages.set(urlHash, mapping);
    for (const candidate of [row.url, row.normalized_url, row.final_url]) {
      const mappedUrl = nullableText(candidate);
      if (mappedUrl !== null && !documentsByUrl.has(mappedUrl)) {
        documentsByUrl.set(mappedUrl, ids.documentId);
      }
    }
  }
  return Object.freeze({
    pages,
    documentsByUrl,
    mappedLinks: groupedLinks.mappedCount,
    unmappedLinks: groupedLinks.unmapped,
  });
}

function insertLabels(
  target: SqliteConnection,
  rows: readonly LegacyRow[],
  pages: ReadonlyMap<string, PageMapping>,
): Readonly<{ mapped: number; unmapped: readonly string[] }> {
  target.exec(
    `DELETE FROM document_labels
     WHERE label_kind = 'legacy.page-classification'
       AND document_id IN (SELECT document_id FROM documents WHERE parser_name = 'legacy-a')`,
  );
  const insert = target.prepare<
    [string, string, string, string, string, number, string, string]
  >(
    `INSERT INTO document_labels (
       document_id, classifier_name, classifier_version, label_kind,
       label_value, confidence, metadata_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const unmapped: string[] = [];
  let mapped = 0;
  for (const row of rows) {
    const urlHash = requiredText(row, 'url_hash', 'page_labels');
    const provider = requiredText(row, 'provider', 'page_labels');
    const page = pages.get(urlHash);
    if (!page) {
      unmapped.push(JSON.stringify([urlHash, provider]));
      continue;
    }
    const version = nullableText(row.model) ?? 'legacy-unknown';
    const labelValue = JSON.stringify({
      isAsset: legacyBoolean(row.is_asset),
      assetType: nullableText(row.asset_type),
      isDiscovery: legacyBoolean(row.is_discovery),
      discoveryType: nullableText(row.discovery_type),
      role: nullableText(row.role),
      entityName: nullableText(row.entity_name),
    });
    const labeledAt = normalizeInstant(row.labeled_at, page.fetchedAt);
    const rawJson = nullableText(row.raw_json);
    const metadata = JSON.stringify({
      legacy: { table: 'page_labels', urlHash, provider },
      evidence: nullableText(row.evidence),
      labeledAt,
      rawJsonHash: rawJson === null ? null : prefixedSha256(rawJson),
      confidenceWasNull: nullableNumber(row.confidence) === null,
    });
    insert.run(
      page.documentId,
      provider,
      version,
      'legacy.page-classification',
      labelValue,
      confidence(row.confidence, 0),
      metadata,
      labeledAt,
    );
    mapped++;
  }
  return Object.freeze({ mapped, unmapped: Object.freeze(unmapped.sort()) });
}

function entityMetadata(row: LegacyRow): string {
  return JSON.stringify({
    legacy: { table: 'entities', entityId: requiredText(row, 'entity_id', 'entities') },
    layer: nullableText(row.layer),
    category: nullableText(row.category),
    purpose: nullableText(row.purpose),
    homepage: nullableText(row.homepage),
    vendorOrOrg: nullableText(row.vendor_or_org),
    repoUrl: nullableText(row.repo_url),
    license: nullableText(row.license),
    language: nullableText(row.lang),
    firstSeenPage: nullableText(row.first_seen_page),
  });
}

function insertEntities(
  target: SqliteConnection,
  data: LegacyData,
  pages: ReadonlyMap<string, PageMapping>,
): Readonly<{
  sourceEntityIds: ReadonlySet<string>;
  mappedAliases: number;
  unmappedAliases: readonly string[];
}> {
  const insertEntity = target.prepare<[string, string, string, string | null, string, string, string]>(
    `INSERT INTO entities (
       entity_id, kind, canonical_name, description, metadata_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_id) DO UPDATE SET
       kind = excluded.kind,
       canonical_name = excluded.canonical_name,
       description = excluded.description,
       metadata_json = excluded.metadata_json,
       updated_at = excluded.updated_at`,
  );
  const sourceEntityIds = new Set<string>();
  const aliasesByEntity = new Map<string, Set<string>>();
  for (const row of data.entities) {
    const entityId = requiredText(row, 'entity_id', 'entities');
    const canonical = requiredText(row, 'canonical', 'entities');
    const kind = requiredText(row, 'kind', 'entities');
    const firstSeenPage = nullableText(row.first_seen_page);
    const pageCreatedAt = firstSeenPage === null ? undefined : pages.get(firstSeenPage)?.fetchedAt;
    const updatedAt = normalizeInstant(row.updated_at, pageCreatedAt ?? LEGACY_EPOCH);
    const createdAt = pageCreatedAt ?? updatedAt;
    insertEntity.run(
      entityId,
      kind,
      canonical,
      nullableText(row.description),
      entityMetadata(row),
      createdAt,
      updatedAt,
    );
    sourceEntityIds.add(entityId);
    aliasesByEntity.set(entityId, new Set(stringArray(row.aliases)));
  }

  const unmapped: string[] = [];
  for (const row of data.entityAliases) {
    const entityId = requiredText(row, 'entity_id', 'entity_aliases');
    const alias = requiredText(row, 'alias_norm', 'entity_aliases');
    const aliases = aliasesByEntity.get(entityId);
    if (!aliases) {
      unmapped.push(JSON.stringify([entityId, alias]));
      continue;
    }
    aliases.add(alias);
  }
  const insertAlias = target.prepare<[string, string]>(
    'INSERT OR IGNORE INTO entity_aliases (entity_id, alias) VALUES (?, ?)',
  );
  let mappedAliases = 0;
  for (const [entityId, aliases] of [...aliasesByEntity.entries()].sort()) {
    for (const alias of [...aliases].sort()) {
      insertAlias.run(entityId, alias);
      mappedAliases++;
    }
  }
  return Object.freeze({
    sourceEntityIds,
    mappedAliases,
    unmappedAliases: Object.freeze(unmapped.sort()),
  });
}

function insertInstances(
  target: SqliteConnection,
  rows: readonly LegacyRow[],
  sourceEntityIds: ReadonlySet<string>,
  documentsByUrl: ReadonlyMap<string, string>,
): Readonly<{ mapped: number; placeholders: number }> {
  const insertEntity = target.prepare<[string, string, string, string, string, string, string]>(
    `INSERT INTO entities (
       entity_id, kind, canonical_name, description, metadata_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_id) DO NOTHING`,
  );
  const findEntity = target.prepare<[string], { kind: string }>(
    'SELECT kind FROM entities WHERE entity_id = ?',
  );
  const insertInstance = target.prepare<
    [string, string, string | null, string, string, number | null, string]
  >(
    `INSERT INTO entity_instances (
       instance_id, entity_id, document_id, instance_kind,
       value_json, confidence, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(instance_id) DO UPDATE SET
       entity_id = excluded.entity_id,
       document_id = excluded.document_id,
       instance_kind = excluded.instance_kind,
       value_json = excluded.value_json,
       confidence = excluded.confidence,
       created_at = excluded.created_at`,
  );
  const placeholderIds = new Set<string>();
  for (const row of rows) {
    const instanceId = requiredText(row, 'instance_id', 'asset_instances');
    const referencedEntityId = nullableText(row.entity_id);
    const entityId = referencedEntityId ?? `legacy-unlinked:${instanceId}`;
    const existingEntity = findEntity.get(entityId);
    const exists = sourceEntityIds.has(entityId) || existingEntity !== undefined;
    const requiresPlaceholder =
      !sourceEntityIds.has(entityId) &&
      (existingEntity === undefined || existingEntity.kind === 'legacy-unlinked');
    const createdAt = normalizeInstant(row.first_seen, normalizeInstant(row.updated_at));
    if (!exists) {
      const displayName = nullableText(row.software) ?? 'Legacy instance';
      const canonicalName = `${displayName} [${entityId}]`;
      insertEntity.run(
        entityId,
        'legacy-unlinked',
        canonicalName,
        'Legacy asset instance 缺少可用 entity 关联',
        JSON.stringify({
          legacy: { table: 'asset_instances', instanceId },
          placeholder: true,
          missingEntityId: referencedEntityId,
        }),
        createdAt,
        normalizeInstant(row.updated_at, createdAt),
      );
    }
    if (requiresPlaceholder) placeholderIds.add(entityId);
    const url = nullableText(row.url);
    const documentId = url === null ? null : documentsByUrl.get(url) ?? null;
    const value = JSON.stringify({
      legacy: { table: 'asset_instances', instanceId },
      software: nullableText(row.software),
      url,
      host: nullableText(row.host),
      port: integerOrNull(row.port),
      ip: nullableText(row.ip),
      version: nullableText(row.version),
      operator: nullableText(row.operator),
      location: nullableText(row.location),
      latitude: nullableNumber(row.lat),
      longitude: nullableNumber(row.lon),
      frequencyBands: stringArray(row.freq_bands),
      access: nullableText(row.access),
      onlineStatus: nullableText(row.online_status),
      source: nullableText(row.source),
      domainId: nullableText(row.domain_id),
      batchId: nullableText(row.batch_id),
      updatedAt: normalizeInstant(row.updated_at, createdAt),
    });
    insertInstance.run(instanceId, entityId, documentId, 'asset', value, null, createdAt);
  }
  return Object.freeze({ mapped: rows.length, placeholders: placeholderIds.size });
}

function relationTuple(row: LegacyRow): Readonly<{
  producerKey: string;
  subjectKey: string;
  predicate: string;
  objectKey: string;
}> {
  return Object.freeze({
    producerKey: legacyRelationProducerKey(row.source),
    subjectKey: legacyRelationNodeKey(row.src_kind, row.src_id),
    predicate: requiredText(row, 'rel', 'edges'),
    objectKey: legacyRelationNodeKey(row.dst_kind, row.dst_id),
  });
}

function insertRelations(target: SqliteConnection, rows: readonly LegacyRow[]): number {
  target.prepare("DELETE FROM relation_assertions WHERE producer_key LIKE 'legacy-a:%'").run();
  const insert = target.prepare<[string, string, string, string, number, string, string]>(
    `INSERT INTO relation_assertions (
       producer_key, subject_key, predicate, object_key,
       confidence, evidence_json, asserted_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const tuple = relationTuple(row);
    insert.run(
      tuple.producerKey,
      tuple.subjectKey,
      tuple.predicate,
      tuple.objectKey,
      confidence(row.confidence, 1),
      JSON.stringify({ legacy: { table: 'edges', source: nullableText(row.source) } }),
      normalizeInstant(row.first_seen),
    );
  }
  new SqliteRelationRepository(target).rebuildProjection();
  return rows.length;
}

function migrateSnapshotData(target: SqliteConnection, data: LegacyData): Readonly<{
  mappedCounts: LegacyMappedCounts;
  unmapped: LegacyMigrationReport['unmapped'];
}> {
  try {
    return target.transaction(() => {
      const pageResult = insertPages(target, data);
      const labelResult = insertLabels(target, data.pageLabels, pageResult.pages);
      const entityResult = insertEntities(target, data, pageResult.pages);
      const instanceResult = insertInstances(
        target,
        data.instances,
        entityResult.sourceEntityIds,
        pageResult.documentsByUrl,
      );
      const relations = insertRelations(target, data.relations);
      return Object.freeze({
        mappedCounts: Object.freeze({
          resources: data.pages.length,
          artifacts: data.pages.length,
          documents: data.pages.length,
          documentLinks: pageResult.mappedLinks,
          documentLabels: labelResult.mapped,
          entities: data.entities.length,
          entityAliases: entityResult.mappedAliases,
          instances: instanceResult.mapped,
          relations,
          placeholderEntities: instanceResult.placeholders,
        }),
        unmapped: Object.freeze({
          links: pageResult.unmappedLinks,
          pageLabels: labelResult.unmapped,
          entityAliases: entityResult.unmappedAliases,
        }),
      });
    }).immediate();
  } catch (cause) {
    if (isAppError(cause)) throw cause;
    legacyError('LEGACY_MIGRATION_FAILED', 'Legacy 数据写入 B 失败，事务已回滚', cause);
  }
}

export function migrateLegacySnapshot(
  snapshotPath: string,
  target: SqliteConnection,
): LegacyMigrationReport {
  if (target.readonly) legacyError('LEGACY_TARGET_READ_ONLY', 'B 目标数据库不能是 read-only');
  migrateDatabase(target);
  let source: InstanceType<typeof Database> | undefined;
  try {
    source = new Database(resolve(snapshotPath), { readonly: true, fileMustExist: true });
    source.pragma('query_only = ON');
    if (source.pragma('integrity_check', { simple: true }) !== 'ok') {
      legacyError('LEGACY_BACKUP_INVALID', 'Legacy SQLite 快照完整性检查失败');
    }
    const data = loadLegacyData(source);
    const result = migrateSnapshotData(target, data);
    return Object.freeze({
      version: 1,
      snapshotPath: resolve(snapshotPath),
      sourceCounts: sourceCounts(data),
      mappedCounts: result.mappedCounts,
      unmapped: result.unmapped,
    });
  } catch (cause) {
    if (isAppError(cause)) throw cause;
    return legacyError('LEGACY_SNAPSHOT_READ_FAILED', '无法读取 Legacy SQLite 快照', cause);
  } finally {
    if (source?.open) source.close();
  }
}

export async function migrateLegacyDatabase(options: Readonly<{
  sourcePath: string;
  snapshotPath: string;
  target: SqliteConnection;
}>): Promise<LegacyMigrationReport> {
  await backupLegacyDatabase(options.sourcePath, options.snapshotPath);
  return migrateLegacySnapshot(options.snapshotPath, options.target);
}

function tupleKey(...values: string[]): string {
  return JSON.stringify(values);
}

function jsonRecord(value: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function legacyMarker(value: string, table: string): Readonly<Record<string, unknown>> | null {
  const parsed = jsonRecord(value);
  const legacy = parsed?.legacy;
  if (legacy === null || typeof legacy !== 'object' || Array.isArray(legacy)) return null;
  const marker = legacy as Record<string, unknown>;
  return marker.table === table ? marker : null;
}

function compareMapping(
  description: LegacyMappingDescription,
  expected: ReadonlyMap<string, string>,
  actual: ReadonlyMap<string, string>,
  targetCount: number,
): LegacyMappingComparison {
  const missingKeys = [...expected.keys()].filter((key) => !actual.has(key)).sort();
  const mismatchedKeys = [...expected.entries()]
    .filter(([key, signature]) => actual.has(key) && actual.get(key) !== signature)
    .map(([key]) => key)
    .sort();
  const unexpectedKeys = [...actual.keys()].filter((key) => !expected.has(key)).sort();
  return Object.freeze({
    ...description,
    sourceCount: expected.size,
    targetCount,
    missingKeys: Object.freeze(missingKeys),
    mismatchedKeys: Object.freeze(mismatchedKeys),
    unexpectedKeys: Object.freeze(unexpectedKeys),
  });
}

function description(name: LegacyMappingDescription['name']): LegacyMappingDescription {
  const mapping = LEGACY_MAPPING_DESCRIPTIONS.find((entry) => entry.name === name);
  if (!mapping) legacyError('LEGACY_MAPPING_MISSING', `缺少 Legacy mapping 描述: ${name}`);
  return mapping;
}

function buildComparison(data: LegacyData, target: SqliteConnection): LegacyDatabaseComparison {
  const pageResourceExpected = new Map<string, string>();
  const pageArtifactExpected = new Map<string, string>();
  const pageDocumentExpected = new Map<string, string>();
  for (const row of data.pages) {
    const urlHash = requiredText(row, 'url_hash', 'pages');
    const url = requiredText(row, 'url', 'pages');
    const ids = legacyPageIds(urlHash);
    pageResourceExpected.set(urlHash, tupleKey(ids.resourceId, url));
    pageArtifactExpected.set(urlHash, ids.artifactId);
    pageDocumentExpected.set(urlHash, ids.documentId);
  }

  const resourceRows = target
    .prepare<[], { resource_id: string; locator_json: string; metadata_json: string }>(
      'SELECT resource_id, locator_json, metadata_json FROM resources',
    )
    .all();
  const pageResourceActual = new Map<string, string>();
  let resourceTargetCount = 0;
  for (const row of resourceRows) {
    const marker = legacyMarker(row.metadata_json, 'pages');
    const urlHash = nullableText(marker?.urlHash);
    if (urlHash === null) continue;
    resourceTargetCount++;
    const locator = jsonRecord(row.locator_json);
    pageResourceActual.set(urlHash, tupleKey(row.resource_id, nullableText(locator?.url) ?? ''));
  }

  const artifactRows = target
    .prepare<[], { artifact_id: string; metadata_json: string }>(
      'SELECT artifact_id, metadata_json FROM artifacts',
    )
    .all();
  const pageArtifactActual = new Map<string, string>();
  let artifactTargetCount = 0;
  for (const row of artifactRows) {
    const marker = legacyMarker(row.metadata_json, 'pages');
    const urlHash = nullableText(marker?.urlHash);
    if (urlHash === null) continue;
    artifactTargetCount++;
    pageArtifactActual.set(urlHash, row.artifact_id);
  }

  const documentRows = target
    .prepare<[string], { document_id: string; metadata_json: string }>(
      'SELECT document_id, metadata_json FROM documents WHERE parser_name = ?',
    )
    .all('legacy-a');
  const pageDocumentActual = new Map<string, string>();
  for (const row of documentRows) {
    const marker = legacyMarker(row.metadata_json, 'pages');
    const urlHash = nullableText(marker?.urlHash);
    if (urlHash !== null) pageDocumentActual.set(urlHash, row.document_id);
  }

  const labelExpected = new Map<string, string>();
  for (const row of data.pageLabels) {
    const urlHash = requiredText(row, 'url_hash', 'page_labels');
    const provider = requiredText(row, 'provider', 'page_labels');
    labelExpected.set(
      tupleKey(urlHash, provider),
      tupleKey(legacyPageIds(urlHash).documentId, provider, nullableText(row.model) ?? 'legacy-unknown'),
    );
  }
  const labelRows = target
    .prepare<[], { document_id: string; classifier_name: string; classifier_version: string; metadata_json: string }>(
      `SELECT document_id, classifier_name, classifier_version, metadata_json
       FROM document_labels WHERE label_kind = 'legacy.page-classification'`,
    )
    .all();
  const labelActual = new Map<string, string>();
  for (const row of labelRows) {
    const marker = legacyMarker(row.metadata_json, 'page_labels');
    const urlHash = nullableText(marker?.urlHash);
    const provider = nullableText(marker?.provider);
    if (urlHash === null || provider === null) continue;
    labelActual.set(
      tupleKey(urlHash, provider),
      tupleKey(row.document_id, row.classifier_name, row.classifier_version),
    );
  }

  const entityExpected = new Map<string, string>();
  for (const row of data.entities) {
    const entityId = requiredText(row, 'entity_id', 'entities');
    entityExpected.set(entityId, entityId);
  }
  const entityRows = target
    .prepare<[], { entity_id: string; metadata_json: string }>('SELECT entity_id, metadata_json FROM entities')
    .all();
  const entityActual = new Map<string, string>();
  let entityTargetCount = 0;
  for (const row of entityRows) {
    if (!legacyMarker(row.metadata_json, 'entities')) continue;
    entityTargetCount++;
    entityActual.set(row.entity_id, row.entity_id);
  }

  const instanceExpected = new Map<string, string>();
  for (const row of data.instances) {
    const instanceId = requiredText(row, 'instance_id', 'asset_instances');
    instanceExpected.set(instanceId, instanceId);
  }
  const instanceRows = target
    .prepare<[], { instance_id: string; value_json: string }>(
      'SELECT instance_id, value_json FROM entity_instances',
    )
    .all();
  const instanceActual = new Map<string, string>();
  let instanceTargetCount = 0;
  for (const row of instanceRows) {
    if (!legacyMarker(row.value_json, 'asset_instances')) continue;
    instanceTargetCount++;
    instanceActual.set(row.instance_id, row.instance_id);
  }

  const relationExpected = new Map<string, string>();
  for (const row of data.relations) {
    const tuple = relationTuple(row);
    const key = tupleKey(tuple.producerKey, tuple.subjectKey, tuple.predicate, tuple.objectKey);
    relationExpected.set(key, key);
  }
  const relationRows = target
    .prepare<[], { producer_key: string; subject_key: string; predicate: string; object_key: string }>(
      `SELECT producer_key, subject_key, predicate, object_key
       FROM relation_assertions WHERE producer_key LIKE 'legacy-a:%'`,
    )
    .all();
  const relationActual = new Map<string, string>();
  for (const row of relationRows) {
    const key = tupleKey(row.producer_key, row.subject_key, row.predicate, row.object_key);
    relationActual.set(key, key);
  }

  const mappings = Object.freeze([
    compareMapping(description('page-resource-url'), pageResourceExpected, pageResourceActual, resourceTargetCount),
    compareMapping(description('page-artifact-id'), pageArtifactExpected, pageArtifactActual, artifactTargetCount),
    compareMapping(description('page-document-id'), pageDocumentExpected, pageDocumentActual, documentRows.length),
    compareMapping(description('page-label'), labelExpected, labelActual, labelRows.length),
    compareMapping(description('entity-id'), entityExpected, entityActual, entityTargetCount),
    compareMapping(description('instance-id'), instanceExpected, instanceActual, instanceTargetCount),
    compareMapping(description('relation-key'), relationExpected, relationActual, relationRows.length),
  ]);
  return Object.freeze({
    version: 1,
    equal: mappings.every(
      (mapping) =>
        mapping.sourceCount === mapping.targetCount &&
        mapping.missingKeys.length === 0 &&
        mapping.mismatchedKeys.length === 0 &&
        mapping.unexpectedKeys.length === 0,
    ),
    mappings,
  });
}

export function compareLegacySnapshotToNext(
  snapshotPath: string,
  target: SqliteConnection,
): LegacyDatabaseComparison {
  let source: InstanceType<typeof Database> | undefined;
  try {
    source = new Database(resolve(snapshotPath), { readonly: true, fileMustExist: true });
    source.pragma('query_only = ON');
    return buildComparison(loadLegacyData(source), target);
  } catch (cause) {
    if (isAppError(cause)) throw cause;
    return legacyError('LEGACY_COMPARISON_FAILED', 'A/B 数据库映射比较失败', cause);
  } finally {
    if (source?.open) source.close();
  }
}
