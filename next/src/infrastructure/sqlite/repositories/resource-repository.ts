import { createHash } from 'node:crypto';
import type {
  PutArtifactResult,
  PutDocumentInput,
  PutDocumentResult,
  PutResourceResult,
  ResourceRepository,
  ResourceSourceRecord,
  StoredDocument,
  StoredResource,
} from '../../../application/ports/resource-repository.js';
import { AppError, isAppError, type JsonValue } from '../../../domain/errors.js';
import {
  artifactId,
  documentId,
  instant,
  resourceId,
  type ArtifactId,
  type DocumentId,
  type ResourceId,
} from '../../../domain/ids.js';
import {
  createArtifact,
  resourceSchema,
  type Artifact,
  type Resource,
} from '../../../domain/resources.js';
import type { SqliteConnection } from '../connection.js';

interface ResourceRow {
  resource_id: string;
  kind: Resource['kind'];
  canonical_key: string;
  locator_json: string;
  discovered_at: string;
  metadata_json: string;
}

interface ResourceSourceRow {
  source_kind: string;
  source_key: string;
  first_seen_at: string;
  last_seen_at: string;
}

interface ArtifactRow {
  artifact_id: string;
  resource_id: string;
  content_hash: string;
  media_type: string;
  byte_length: number;
  storage_key: string;
  collected_at: string;
  metadata_json: string;
}

interface DocumentRow {
  document_id: string;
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

function resourceError(code: string, message: string, cause?: unknown, retryable = false): never {
  throw new AppError({ code, message, retryable, cause });
}

function textHash(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

export class SqliteResourceRepository implements ResourceRepository {
  constructor(private readonly database: SqliteConnection) {}

  putResource(resource: Resource): PutResourceResult {
    return this.writeTransaction(() => {
      const inserted = this.database
        .prepare<[string, string, string, string, string, string, string, string]>(
          `INSERT INTO resources (
             resource_id, kind, canonical_key, locator_json, discovered_at,
             metadata_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(kind, canonical_key) DO NOTHING`,
        )
        .run(
          resource.resourceId,
          resource.kind,
          resource.canonicalKey,
          JSON.stringify(resource.locator),
          resource.discoveredAt,
          JSON.stringify(resource.metadata),
          resource.discoveredAt,
          resource.discoveredAt,
        );
      const canonical = this.database
        .prepare<[string, string], ResourceRow>(
          'SELECT * FROM resources WHERE kind = ? AND canonical_key = ?',
        )
        .get(resource.kind, resource.canonicalKey);
      if (!canonical) resourceError('RESOURCE_REPOSITORY_CORRUPT', 'canonical resource 不存在');
      this.database
        .prepare<[string, string, string, string, string]>(
          `INSERT INTO resource_sources (
             resource_id, source_kind, source_key, first_seen_at, last_seen_at
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(resource_id, source_kind, source_key) DO UPDATE SET
             last_seen_at = MAX(resource_sources.last_seen_at, excluded.last_seen_at)`,
        )
        .run(
          canonical.resource_id,
          resource.source.kind,
          resource.source.key,
          resource.discoveredAt,
          resource.discoveredAt,
        );
      this.database
        .prepare<[string, string]>('UPDATE resources SET updated_at = MAX(updated_at, ?) WHERE resource_id = ?')
        .run(resource.discoveredAt, canonical.resource_id);
      return Object.freeze({
        created: inserted.changes === 1,
        stored: this.requireResource(resourceId(canonical.resource_id)),
      });
    });
  }

  getResource(id: ResourceId): StoredResource | null {
    const row = this.database
      .prepare<[string], ResourceRow>('SELECT * FROM resources WHERE resource_id = ?')
      .get(id);
    return row ? this.toStoredResource(row) : null;
  }

  putArtifact(artifact: Artifact): PutArtifactResult {
    return this.writeTransaction(() => {
      const sameId = this.database
        .prepare<[string], ArtifactRow>('SELECT * FROM artifacts WHERE artifact_id = ?')
        .get(artifact.artifactId);
      if (sameId) {
        if (!this.sameArtifact(sameId, artifact)) {
          resourceError(
            'ARTIFACT_IMMUTABLE_CONFLICT',
            `artifact 已存在且描述不同: ${artifact.artifactId}`,
          );
        }
        return Object.freeze({ created: false, artifact: this.toArtifact(sameId) });
      }

      const sameHash = this.database
        .prepare<[string], ArtifactRow>('SELECT * FROM artifacts WHERE content_hash = ?')
        .get(artifact.contentHash);
      if (sameHash) {
        if (
          sameHash.byte_length !== artifact.byteLength ||
          sameHash.media_type !== artifact.mediaType
        ) {
          resourceError(
            'ARTIFACT_IMMUTABLE_CONFLICT',
            `content hash 对应的 Artifact 描述冲突: ${artifact.contentHash}`,
          );
        }
        return Object.freeze({ created: false, artifact: this.toArtifact(sameHash) });
      }

      this.database
        .prepare<[string, string, string, string, number, string, string, string, string]>(
          `INSERT INTO artifacts (
             artifact_id, resource_id, content_hash, media_type, byte_length,
             storage_key, collected_at, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          artifact.artifactId,
          artifact.resourceId,
          artifact.contentHash,
          artifact.mediaType,
          artifact.byteLength,
          artifact.storageKey,
          artifact.collectedAt,
          JSON.stringify(artifact.metadata),
          artifact.collectedAt,
        );
      return Object.freeze({ created: true, artifact: this.requireArtifact(artifact.artifactId) });
    });
  }

  getArtifact(id: ArtifactId): Artifact | null {
    const row = this.database
      .prepare<[string], ArtifactRow>('SELECT * FROM artifacts WHERE artifact_id = ?')
      .get(id);
    return row ? this.toArtifact(row) : null;
  }

  putDocument(input: PutDocumentInput): PutDocumentResult {
    if (!input.textStorageRef.trim()) {
      resourceError('DOCUMENT_STORAGE_REF_INVALID', 'textStorageRef 不能为空');
    }
    const hash = textHash(input.document.text);
    const byteLength = Buffer.byteLength(input.document.text, 'utf8');
    return this.writeTransaction(() => {
      const sameId = this.database
        .prepare<[string], DocumentRow>('SELECT * FROM documents WHERE document_id = ?')
        .get(input.document.documentId);
      if (sameId) {
        if (!this.sameDocument(sameId, input, hash, byteLength)) {
          resourceError(
            'DOCUMENT_IMMUTABLE_CONFLICT',
            `document 已存在且描述不同: ${input.document.documentId}`,
          );
        }
        return Object.freeze({ created: false, document: this.toDocument(sameId) });
      }

      const sameParser = this.database
        .prepare<[string, string, string], DocumentRow>(
          `SELECT * FROM documents
            WHERE artifact_id = ? AND parser_name = ? AND parser_version = ?`,
        )
        .get(
          input.document.artifactId,
          input.document.parser.name,
          input.document.parser.version,
        );
      if (sameParser) {
        if (sameParser.text_hash !== hash) {
          resourceError(
            'DOCUMENT_IMMUTABLE_CONFLICT',
            '同一 Artifact 和 parser version 产生了不同文本',
          );
        }
        return Object.freeze({ created: false, document: this.toDocument(sameParser) });
      }

      this.database
        .prepare<
          [
            string,
            string,
            string,
            string,
            string | null,
            string,
            string,
            number,
            string,
            string,
            string | null,
            string,
            string,
          ]
        >(
          `INSERT INTO documents (
             document_id, artifact_id, parser_name, parser_version, title,
             text_storage_ref, text_hash, text_byte_length, links_json,
             media_type, language, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.document.documentId,
          input.document.artifactId,
          input.document.parser.name,
          input.document.parser.version,
          input.document.title,
          input.textStorageRef,
          hash,
          byteLength,
          JSON.stringify(input.document.links),
          input.document.mediaType,
          input.document.language,
          JSON.stringify(input.document.metadata),
          input.document.createdAt,
        );
      return Object.freeze({
        created: true,
        document: this.requireDocument(input.document.documentId),
      });
    });
  }

  getDocument(id: DocumentId): StoredDocument | null {
    const row = this.database
      .prepare<[string], DocumentRow>('SELECT * FROM documents WHERE document_id = ?')
      .get(id);
    return row ? this.toDocument(row) : null;
  }

  listDocuments(id: ArtifactId): readonly StoredDocument[] {
    return Object.freeze(
      this.database
        .prepare<[string], DocumentRow>(
          'SELECT * FROM documents WHERE artifact_id = ? ORDER BY parser_name, parser_version, document_id',
        )
        .all(id)
        .map((row) => this.toDocument(row)),
    );
  }

  private writeTransaction<Result>(operation: () => Result): Result {
    try {
      return this.database.transaction(operation).immediate();
    } catch (cause) {
      if (isAppError(cause)) throw cause;
      const sqliteCode =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '';
      resourceError(
        'RESOURCE_REPOSITORY_WRITE_FAILED',
        'resource repository 事务失败',
        cause,
        sqliteCode === 'SQLITE_BUSY',
      );
    }
  }

  private sameArtifact(row: ArtifactRow, artifact: Artifact): boolean {
    return (
      row.resource_id === artifact.resourceId &&
      row.content_hash === artifact.contentHash &&
      row.media_type === artifact.mediaType &&
      row.byte_length === artifact.byteLength &&
      row.storage_key === artifact.storageKey &&
      row.collected_at === artifact.collectedAt &&
      row.metadata_json === JSON.stringify(artifact.metadata)
    );
  }

  private sameDocument(
    row: DocumentRow,
    input: PutDocumentInput,
    hash: string,
    byteLength: number,
  ): boolean {
    return (
      row.artifact_id === input.document.artifactId &&
      row.parser_name === input.document.parser.name &&
      row.parser_version === input.document.parser.version &&
      row.title === input.document.title &&
      row.text_storage_ref === input.textStorageRef &&
      row.text_hash === hash &&
      row.text_byte_length === byteLength &&
      row.links_json === JSON.stringify(input.document.links) &&
      row.media_type === input.document.mediaType &&
      row.language === input.document.language &&
      row.metadata_json === JSON.stringify(input.document.metadata)
    );
  }

  private toArtifact(row: ArtifactRow): Artifact {
    return createArtifact({
      schemaVersion: 1,
      artifactId: row.artifact_id,
      resourceId: row.resource_id,
      contentHash: row.content_hash,
      mediaType: row.media_type,
      byteLength: row.byte_length,
      storageKey: row.storage_key,
      collectedAt: row.collected_at,
      metadata: JSON.parse(row.metadata_json) as Record<string, JsonValue>,
    });
  }

  private toDocument(row: DocumentRow): StoredDocument {
    return Object.freeze({
      documentId: documentId(row.document_id),
      artifactId: artifactId(row.artifact_id),
      parser: Object.freeze({ name: row.parser_name, version: row.parser_version }),
      title: row.title,
      text: Object.freeze({
        storageRef: row.text_storage_ref,
        contentHash: row.text_hash,
        byteLength: row.text_byte_length,
      }),
      links: Object.freeze(JSON.parse(row.links_json) as string[]),
      mediaType: row.media_type,
      language: row.language,
      metadata: Object.freeze(JSON.parse(row.metadata_json) as Record<string, JsonValue>),
      createdAt: instant(row.created_at),
    });
  }

  private toStoredResource(row: ResourceRow): StoredResource {
    const sources = this.database
      .prepare<[string], ResourceSourceRow>(
        `SELECT * FROM resource_sources
          WHERE resource_id = ?
          ORDER BY source_kind, source_key`,
      )
      .all(row.resource_id)
      .map(
        (source): ResourceSourceRecord =>
          Object.freeze({
            kind: source.source_kind,
            key: source.source_key,
            firstSeenAt: instant(source.first_seen_at),
            lastSeenAt: instant(source.last_seen_at),
          }),
      );
    if (sources.length === 0) {
      resourceError('RESOURCE_REPOSITORY_CORRUPT', `resource 缺少 source: ${row.resource_id}`);
    }
    const primarySource = sources[0];
    if (!primarySource) resourceError('RESOURCE_REPOSITORY_CORRUPT', 'resource source 读取失败');
    const resource = resourceSchema.parse({
      schemaVersion: 1,
      resourceId: row.resource_id,
      kind: row.kind,
      canonicalKey: row.canonical_key,
      locator: JSON.parse(row.locator_json),
      discoveredAt: row.discovered_at,
      source: { kind: primarySource.kind, key: primarySource.key },
      metadata: JSON.parse(row.metadata_json),
    });
    return Object.freeze({ resource, sources: Object.freeze(sources) });
  }

  private requireResource(id: ResourceId): StoredResource {
    const stored = this.getResource(id);
    if (!stored) resourceError('RESOURCE_NOT_FOUND', `resource 不存在: ${id}`);
    return stored;
  }

  private requireArtifact(id: ArtifactId): Artifact {
    const artifact = this.getArtifact(id);
    if (!artifact) resourceError('ARTIFACT_NOT_FOUND', `artifact 不存在: ${id}`);
    return artifact;
  }

  private requireDocument(id: DocumentId): StoredDocument {
    const document = this.getDocument(id);
    if (!document) resourceError('DOCUMENT_NOT_FOUND', `document 不存在: ${id}`);
    return document;
  }
}
