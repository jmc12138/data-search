import type { JsonValue } from '../../domain/errors.js';
import type { ArtifactId, DocumentId, Instant, ResourceId } from '../../domain/ids.js';
import type { Artifact, Document, Resource } from '../../domain/resources.js';

export interface ResourceSourceRecord {
  readonly kind: string;
  readonly key: string;
  readonly firstSeenAt: Instant;
  readonly lastSeenAt: Instant;
}

export interface StoredResource {
  readonly resource: Resource;
  readonly sources: readonly ResourceSourceRecord[];
}

export interface PutResourceResult {
  readonly created: boolean;
  readonly stored: StoredResource;
}

export interface PutArtifactResult {
  readonly created: boolean;
  readonly artifact: Artifact;
}

export interface StoredTextReference {
  readonly storageRef: string;
  readonly contentHash: string;
  readonly byteLength: number;
}

export interface StoredDocument {
  readonly documentId: DocumentId;
  readonly artifactId: ArtifactId;
  readonly parser: { readonly name: string; readonly version: string };
  readonly title: string | null;
  readonly text: StoredTextReference;
  readonly links: readonly string[];
  readonly mediaType: string;
  readonly language: string | null;
  readonly metadata: Readonly<Record<string, JsonValue>>;
  readonly createdAt: Instant;
}

export interface PutDocumentInput {
  readonly document: Document;
  readonly textStorageRef: string;
}

export interface PutDocumentResult {
  readonly created: boolean;
  readonly document: StoredDocument;
}

export interface ResourceRepository {
  putResource(resource: Resource): PutResourceResult;
  getResource(resourceId: ResourceId): StoredResource | null;
  putArtifact(artifact: Artifact): PutArtifactResult;
  getArtifact(artifactId: ArtifactId): Artifact | null;
  putDocument(input: PutDocumentInput): PutDocumentResult;
  getDocument(documentId: DocumentId): StoredDocument | null;
  listDocuments(artifactId: ArtifactId): readonly StoredDocument[];
}
