import type { SqliteDatabase } from '../storage/database.js';
import { clearSearchDirty } from '../storage/index-state.js';
import { collectDocs, rebuildFts, rebuildVec } from '../search/store.js';

export interface IndexMaintenanceResult {
  fts: number;
  vec: number | null;
  indexPending: boolean;
}

function hasExistingVectorIndex(db: SqliteDatabase): boolean {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_vec'").get();
  if (!exists) return false;
  return Number((db.prepare('SELECT COUNT(*) AS n FROM search_vec').get() as { n: number }).n) > 0;
}

/**
 * Publisher is the only component allowed to mutate derived search indexes.
 * A fresh target has no vector rows, so avoid loading the embedding model until
 * an existing vector index needs to be kept in sync.
 */
export async function maintainSearchIndexes(db: SqliteDatabase): Promise<IndexMaintenanceResult> {
  const docs = collectDocs(db);
  const fts = rebuildFts(db, docs);
  const vec = hasExistingVectorIndex(db) ? await rebuildVec(db, docs) : null;
  clearSearchDirty(db);
  return { fts, vec, indexPending: false };
}
