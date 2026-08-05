import type { SqliteDatabase } from '../storage/database.js';

const memo = new WeakMap<object, boolean>();

/** entity_reviews 表是否存在（每库只查一次 sqlite_master）。 */
export function hasEntityReviews(db: SqliteDatabase): boolean {
  let v = memo.get(db);
  if (v === undefined) {
    v = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entity_reviews'").get());
    memo.set(db, v);
  }
  return v;
}

/**
 * 隐藏子句：审查判不相关（relevant=0）的实体不对外暴露。
 * `entityCol` 为带表限定的 entity_id 列（如 `e.entity_id`、`entities.entity_id`），
 * 拼到 WHERE / JOIN ON 后；表不存在时返回空串（行为退化为本功能上线前）。
 */
export function hiddenEntityClause(db: SqliteDatabase, entityCol: string): string {
  return hasEntityReviews(db)
    ? ` AND NOT EXISTS(SELECT 1 FROM entity_reviews r WHERE r.entity_id=${entityCol} AND r.relevant=0)`
    : '';
}

/** 按 canonical 隐藏（github_repos/protocol_summaries/asset_instances 等以 canonical/软件名关联的表）。 */
export function hiddenCanonicalClause(db: SqliteDatabase, canonicalCol: string): string {
  return hasEntityReviews(db)
    ? ` AND NOT EXISTS(SELECT 1 FROM entity_reviews r JOIN entities e2 ON e2.entity_id=r.entity_id
             WHERE e2.canonical=${canonicalCol} AND r.relevant=0)`
    : '';
}
