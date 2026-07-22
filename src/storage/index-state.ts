import type Database from 'better-sqlite3';

type DB = InstanceType<typeof Database>;

const DIRTY_KEY = 'search_dirty';
const REINDEX_AT_KEY = 'search_reindex_at';

function hasTable(db: DB): boolean {
  const row = db
    .prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='index_state'")
    .get() as { c: number };
  return row.c > 0;
}

/** 抽取/富集写入实体或实例后标记搜索索引为脏，供服务端增量 reindex 判定。 */
export function markSearchDirty(db: DB): void {
  if (!hasTable(db)) return;
  db.prepare(
    "INSERT INTO index_state (k, v) VALUES (?, '1') ON CONFLICT(k) DO UPDATE SET v='1'",
  ).run(DIRTY_KEY);
}

/** 索引是否脏（有新数据未进索引）。 */
export function isSearchDirty(db: DB): boolean {
  if (!hasTable(db)) return false;
  const row = db.prepare('SELECT v FROM index_state WHERE k=?').get(DIRTY_KEY) as { v: string } | undefined;
  return row?.v === '1';
}

/** 清脏标记并记录本次 reindex 时间。 */
export function clearSearchDirty(db: DB): void {
  if (!hasTable(db)) return;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare("INSERT INTO index_state (k, v) VALUES (?, '0') ON CONFLICT(k) DO UPDATE SET v='0'").run(DIRTY_KEY);
    db.prepare('INSERT INTO index_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=?').run(
      REINDEX_AT_KEY,
      now,
      now,
    );
  })();
}
