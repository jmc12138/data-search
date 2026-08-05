import { createHash } from 'node:crypto';
import { makeBgeEmbedder, type Embedder } from '../frontier/semantic.js';
import { isSearchDirty } from '../storage/index-state.js';

import type { SqliteDatabase as DB } from '../storage/database.js';

/** 统一检索文档：只索引提炼后的结构化数据（软件/协议/硬件/资产/聚合站），摘要并入对应实体的语料。 */
export interface SearchDoc {
  kind: 'software' | 'protocol' | 'hardware' | 'asset' | 'aggregator';
  ref: string; // 归属实体/实例/页面主键，供前端回链
  title: string;
  body: string;
  url: string | null;
}

/** entity_id → 领域文本（name_zh name_en slug），并入检索语料，供「水声/卫星…」等按域召回（内部参考）。 */
function loadDomainText(db: DB): { forEntity: (id: string) => string; forDomainId: (id: string | null) => string } {
  const domName = new Map<string, string>();
  const empty = { forEntity: () => '', forDomainId: () => '' };
  try {
    for (const r of db.prepare('SELECT domain_id, name_zh, name_en FROM domains').all() as Array<Record<string, unknown>>) {
      domName.set(nz(r.domain_id), [nz(r.name_zh), nz(r.name_en), nz(r.domain_id)].filter(Boolean).join(' '));
    }
    const entDomains = new Map<string, string[]>();
    for (const r of db.prepare('SELECT entity_id, domain_id FROM entity_domains').all() as Array<Record<string, unknown>>) {
      const id = nz(r.entity_id);
      (entDomains.get(id) ?? entDomains.set(id, []).get(id)!).push(nz(r.domain_id));
    }
    return {
      forEntity: (id) => (entDomains.get(id) ?? []).map((d) => domName.get(d) ?? d).join(' '),
      forDomainId: (id) => (id ? domName.get(id) ?? id : ''),
    };
  } catch {
    return empty;
  }
}

export interface SearchHit extends SearchDoc {
  score: number; // 关键词=bm25 归一；向量=余弦(0~1)
}

/** 单条文档 body 编码上限（BGE 输入截断，过长无益且拖慢前向）。 */
const EMBED_BODY_MAX = 1200;

function nz(s: unknown): string {
  return s == null ? '' : String(s);
}

function jsonList(s: unknown): string {
  try {
    const a = JSON.parse(nz(s) || '[]');
    return Array.isArray(a) ? a.map(nz).join(' ') : '';
  } catch {
    return nz(s);
  }
}

/** 从库里读出全部可检索文档（每次 reindex 全量重建，语料 ~万级，成本可接受）。 */
export function collectDocs(db: DB): SearchDoc[] {
  const docs: SearchDoc[] = [];
  const dom = loadDomainText(db);

  const sw = db
    .prepare(
      `SELECT entity_id, canonical, category, aliases, description, purpose, vendor_or_org, repo_url, homepage
       FROM entities WHERE kind='software'`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const r of sw) {
    docs.push({
      kind: 'software',
      ref: nz(r.entity_id),
      title: nz(r.canonical),
      body: [
        nz(r.canonical),
        jsonList(r.aliases),
        nz(r.category),
        nz(r.vendor_or_org),
        nz(r.description),
        nz(r.purpose),
        nz(r.repo_url),
        nz(r.homepage),
        dom.forEntity(nz(r.entity_id)),
      ]
        .filter(Boolean)
        .join(' '),
      url: nz(r.homepage) || nz(r.repo_url) || null,
    });
  }

  const pr = db
    .prepare(`SELECT entity_id, canonical, category, aliases, description, purpose FROM entities WHERE kind='protocol'`)
    .all() as Array<Record<string, unknown>>;
  for (const r of pr) {
    docs.push({
      kind: 'protocol',
      ref: nz(r.entity_id),
      title: nz(r.canonical),
      body: [nz(r.canonical), nz(r.category), jsonList(r.aliases), nz(r.description), nz(r.purpose), dom.forEntity(nz(r.entity_id))]
        .filter(Boolean)
        .join(' '),
      url: null,
    });
  }

  const hw = db
    .prepare(
      `SELECT entity_id, canonical, category, aliases, description, purpose, vendor_or_org, homepage
       FROM entities WHERE kind='hardware'`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const r of hw) {
    docs.push({
      kind: 'hardware',
      ref: nz(r.entity_id),
      title: nz(r.canonical),
      body: [
        nz(r.canonical),
        jsonList(r.aliases),
        nz(r.category),
        nz(r.vendor_or_org),
        nz(r.description),
        nz(r.purpose),
        nz(r.homepage),
        dom.forEntity(nz(r.entity_id)),
      ]
        .filter(Boolean)
        .join(' '),
      url: nz(r.homepage) || null,
    });
  }

  const as = db
    .prepare(
      `SELECT instance_id, software, url, host, port, ip, version, operator, location, domain_id
       FROM asset_instances`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const r of as) {
    const hostport = [nz(r.host), r.port ? ':' + nz(r.port) : ''].join('');
    docs.push({
      kind: 'asset',
      ref: nz(r.instance_id),
      title: [nz(r.software), hostport].filter(Boolean).join(' @ ') || nz(r.url),
      body: [
        nz(r.software),
        nz(r.url),
        nz(r.host),
        nz(r.ip),
        nz(r.port),
        nz(r.version),
        nz(r.operator),
        nz(r.location),
        dom.forDomainId((r.domain_id as string) || null),
      ]
        .filter(Boolean)
        .join(' '),
      url: nz(r.url) || null,
    });
  }

  const ag = db
    .prepare(`SELECT url_hash, url, domain, agg_type, lists_software, domain_id FROM aggregators`)
    .all() as Array<Record<string, unknown>>;
  for (const r of ag) {
    docs.push({
      kind: 'aggregator',
      ref: nz(r.url_hash),
      title: nz(r.domain) || nz(r.url),
      body: [nz(r.domain), nz(r.agg_type), jsonList(r.lists_software), nz(r.url), dom.forDomainId((r.domain_id as string) || null)]
        .filter(Boolean)
        .join(' '),
      url: nz(r.url) || null,
    });
  }

  // 软件摘要（github_repos）：并入对应 software 实体的检索语料；表不存在时静默跳过。
  try {
    const gh = db
      .prepare(
        `SELECT entity_id, canonical, repo_url, purpose, summary_text, category,
                protocols_json, tech_stack_json, hardware_json, keywords_json
         FROM github_repos WHERE summary_text IS NOT NULL OR purpose IS NOT NULL`,
      )
      .all() as Array<Record<string, unknown>>;
    const flat = (v: unknown): string => {
      try {
        const a = JSON.parse(nz(v));
        return Array.isArray(a) ? a.filter((x) => typeof x === 'string').join(' ') : '';
      } catch {
        return '';
      }
    };
    for (const r of gh) {
      docs.push({
        kind: 'software',
        ref: 'ghsum:' + nz(r.entity_id),
        title: nz(r.canonical),
        body: [
          nz(r.canonical),
          nz(r.purpose),
          nz(r.summary_text),
          nz(r.category),
          flat(r.protocols_json),
          flat(r.tech_stack_json),
          flat(r.hardware_json),
          flat(r.keywords_json),
        ]
          .filter(Boolean)
          .join(' '),
        url: nz(r.repo_url) || null,
      });
    }
  } catch {
    /* github_repos 尚未建 */
  }

  // 聚合站 flash 摘要：并入对应 aggregator 实体的检索语料；表不存在时静默跳过。
  try {
    const ags = db
      .prepare(
        `SELECT url_hash, url, domain, purpose, agg_type, lists_software_json, summary_text
         FROM aggregator_summaries WHERE summary_text IS NOT NULL OR purpose IS NOT NULL`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const r of ags) {
      docs.push({
        kind: 'aggregator',
        ref: 'aggsum:' + nz(r.url_hash),
        title: nz(r.domain) || nz(r.url),
        body: [nz(r.domain), nz(r.purpose), nz(r.agg_type), jsonList(r.lists_software_json), nz(r.summary_text)]
          .filter(Boolean)
          .join(' '),
        url: nz(r.url) || null,
      });
    }
  } catch {
    /* aggregator_summaries 尚未建 */
  }

  // 协议 flash 摘要（合并进对应 protocol 文档的检索语料）。
  try {
    const ps = db
      .prepare(`SELECT canonical, summary_text, purpose FROM protocol_summaries WHERE summary_text IS NOT NULL`)
      .all() as Array<Record<string, unknown>>;
    for (const r of ps) {
      docs.push({
        kind: 'protocol',
        ref: 'protosum:' + nz(r.canonical),
        title: nz(r.canonical),
        body: [nz(r.canonical), nz(r.purpose), nz(r.summary_text)].filter(Boolean).join(' '),
        url: null,
      });
    }
  } catch {
    /* protocol_summaries 尚未建 */
  }

  return docs;
}

/* ------------------------------------------------------------------ *
 * 关键词检索：FTS5（better-sqlite3 默认带 FTS5）。全量重建 search_fts。 *
 * ------------------------------------------------------------------ */

export function ensureFts(db: DB): void {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
       kind UNINDEXED, ref UNINDEXED, title, body, url UNINDEXED, tokenize='unicode61'
     )`,
  );
}

function hasSearchTable(db: DB, name: 'search_fts' | 'search_vec'): boolean {
  return Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name));
}

export function rebuildFts(db: DB, docs: SearchDoc[]): number {
  ensureFts(db);
  const tx = db.transaction((rows: SearchDoc[]) => {
    db.prepare('DELETE FROM search_fts').run();
    const ins = db.prepare('INSERT INTO search_fts(kind,ref,title,body,url) VALUES (?,?,?,?,?)');
    for (const d of rows) ins.run(d.kind, d.ref, d.title, d.body, d.url);
  });
  tx(docs);
  return docs.length;
}

/** 把自由文本转成安全的 FTS5 MATCH 表达式：每个词做前缀匹配、OR 连接。 */
export function toFtsQuery(q: string): string {
  const terms = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 24);
  if (!terms.length) return '';
  return terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}

export function keywordSearch(db: DB, q: string, kind: string, limit: number): SearchHit[] {
  if (!hasSearchTable(db, 'search_fts')) return [];
  ensureFts(db);
  const match = toFtsQuery(q);
  if (!match) return [];
  const kindClause = kind && kind !== 'all' ? ' AND kind = ?' : '';
  const sql = `SELECT kind, ref, title, body, url, bm25(search_fts) AS rank
     FROM search_fts WHERE search_fts MATCH ?${kindClause}
     ORDER BY rank LIMIT ?`;
  const params: Array<string | number> = kindClause ? [match, kind, limit] : [match, limit];
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  // bm25 为负值且越小越相关；取 -rank 后按本批最高分归一到 0~1（越相关分越高），供融合与阈值截断使用。
  const rels = rows.map((r) => Math.max(0, -Number(r.rank)));
  const topRel = Math.max(1e-9, ...rels);
  return rows.map((r, i) => ({
    kind: nz(r.kind) as SearchDoc['kind'],
    ref: nz(r.ref),
    title: nz(r.title),
    body: nz(r.body).slice(0, 300),
    url: (r.url as string) || null,
    score: rels[i] / topRel,
  }));
}

/* ------------------------------------------------------------------ *
 * 向量检索（RAG 召回）：BGE-M3 编码 body，余弦相似度暴力检索（语料万级足够快）。 *
 * ------------------------------------------------------------------ */

export function ensureVecTable(db: DB): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS search_vec (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       kind TEXT, ref TEXT, title TEXT, url TEXT, body TEXT, vec BLOB, dim INTEGER
     )`,
  );
}

function floatsToBlob(v: number[]): Buffer {
  return Buffer.from(new Float32Array(v).buffer);
}
function blobToFloats(b: Buffer): number[] {
  return Array.from(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4));
}

let sharedEmbedder: Embedder | null | undefined;
/** 进程内单例 BGE embedder（worker 线程只加载一次）；加载失败返回 null，RAG 优雅降级。 */
export async function getEmbedder(): Promise<Embedder | null> {
  if (sharedEmbedder === undefined) sharedEmbedder = await makeBgeEmbedder();
  return sharedEmbedder;
}

/* ---- 向量索引：扁平 Float32Array 矩阵 + 预算 L2 范数，检索时只做点积（比 number[][] 逐条重算范数快数倍）。 ---- */

export interface VecMeta {
  kind: SearchDoc['kind'];
  ref: string;
  title: string;
  url: string | null;
  body: string;
}

/** 常驻内存的向量索引：mat 为 n×dim 扁平矩阵，norms[i] 为第 i 条的向量模长（0 表示无效，检索时跳过）。 */
export interface VecIndex {
  metas: VecMeta[];
  mat: Float32Array;
  norms: Float32Array;
  dim: number;
  n: number;
}

function l2norm(v: ArrayLike<number>, len: number): number {
  let s = 0;
  for (let i = 0; i < len; i++) s += (v[i] as number) * (v[i] as number);
  return Math.sqrt(s);
}

/** 由 (meta + 向量) 行构建扁平索引；一次性把各条向量拷进连续矩阵并预算范数。 */
export function buildVecIndex(rows: Array<VecMeta & { vec: number[] }>): VecIndex {
  const n = rows.length;
  const dim = n ? rows[0].vec.length : 0;
  const mat = new Float32Array(n * dim);
  const norms = new Float32Array(n);
  const metas: VecMeta[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = rows[i].vec;
    const off = i * dim;
    for (let j = 0; j < dim; j++) mat[off + j] = v[j] ?? 0;
    norms[i] = l2norm(mat.subarray(off, off + dim), dim);
    metas[i] = { kind: rows[i].kind, ref: rows[i].ref, title: rows[i].title, url: rows[i].url, body: rows[i].body };
  }
  return { metas, mat, norms, dim, n };
}

/** 单条余弦（映射到 0~1）；查询范数 qn 预算好传入，避免重复开方。norms[i]==0 记 0。 */
function cosineAt(idx: VecIndex, qv: number[], qn: number, i: number): number {
  if (idx.norms[i] === 0) return 0;
  const off = i * idx.dim;
  const m = Math.min(idx.dim, qv.length);
  let dot = 0;
  for (let j = 0; j < m; j++) dot += qv[j] * idx.mat[off + j];
  return (dot / (qn * idx.norms[i]) + 1) / 2;
}

/** 纯函数：对索引做全量余弦检索 + kind 过滤 + topK（同步，供单测/回退路径）。 */
export function searchVecIndex(idx: VecIndex, qv: number[], kind: string, limit: number): SearchHit[] {
  const qn = l2norm(qv, qv.length);
  if (!idx.n || qn === 0) return [];
  const scored: SearchHit[] = [];
  for (let i = 0; i < idx.n; i++) {
    const meta = idx.metas[i];
    if (kind && kind !== 'all' && meta.kind !== kind) continue;
    if (idx.norms[i] === 0) continue;
    scored.push({ ...meta, body: meta.body.slice(0, 300), score: cosineAt(idx, qv, qn, i) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// 每个数据库连接独立缓存；跨进程发布后由 data_version/reindex 时间触发重载。
const vecCaches = new WeakMap<DB, { token: string; index: VecIndex }>();

/** 嵌入用的文本（与历史行为一致：title+body 截断）。 */
function embedText(d: SearchDoc): string {
  return (d.title + ' ' + d.body).slice(0, EMBED_BODY_MAX);
}

/** 文档内容指纹：嵌入文本不变则向量不变，reindex 时据此跳过重嵌。 */
export function docHash(d: SearchDoc): string {
  return createHash('sha1').update(embedText(d)).digest('hex');
}

function ensureVecHashColumn(db: DB): void {
  const cols = db.prepare('PRAGMA table_info(search_vec)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'hash')) db.exec('ALTER TABLE search_vec ADD COLUMN hash TEXT');
}

export interface VecExistingRow {
  id: number;
  kind: string;
  ref: string;
  hash: string | null;
}

export interface VecReindexPlan {
  toDelete: number[]; // 库中已不存在于新语料的行（含同 key 重复行）
  toEmbed: Array<{ doc: SearchDoc; hash: string; oldId: number | null }>; // 新增/内容变更，需重嵌
  total: number; // 去重后语料总数
}

/** 纯函数：比对库中现有 (kind,ref,hash) 与新语料，算出增量 reindex 计划（只重嵌变更条目）。 */
export function planVecReindex(existing: VecExistingRow[], docs: SearchDoc[]): VecReindexPlan {
  const key = (kind: string, ref: string): string => kind + '\u0000' + ref;
  const byKey = new Map<string, SearchDoc>();
  for (const d of docs) byKey.set(key(d.kind, d.ref), d);
  const toDelete: number[] = [];
  const oldByKey = new Map<string, VecExistingRow>();
  for (const r of existing) {
    const k = key(r.kind, r.ref);
    const dup = oldByKey.get(k);
    if (dup) toDelete.push(dup.id); // 同 key 重复行：保留最后一条，其余删除
    oldByKey.set(k, r);
    if (!byKey.has(k)) toDelete.push(r.id);
  }
  const toEmbed: VecReindexPlan['toEmbed'] = [];
  for (const [k, d] of byKey) {
    const h = docHash(d);
    const old = oldByKey.get(k);
    if (!old || old.hash !== h) toEmbed.push({ doc: d, hash: h, oldId: old ? old.id : null });
  }
  return { toDelete, toEmbed, total: byKey.size };
}

/** 增量重建向量索引：只对新增/内容变更的文档重跑 BGE 嵌入，未变条目直接复用库中向量（日常 reindex 从分钟级降到秒级）。 */
export async function rebuildVec(db: DB, docs: SearchDoc[]): Promise<number> {
  ensureVecTable(db);
  ensureVecHashColumn(db);
  const existing = db.prepare('SELECT id, kind, ref, hash FROM search_vec').all() as VecExistingRow[];
  const plan = planVecReindex(existing, docs);
  const vecs: number[][] = [];
  if (plan.toEmbed.length) {
    const embed = await getEmbedder();
    if (!embed) throw new Error('BGE embedder 不可用，无法建向量索引');
    const BATCH = 64;
    for (let i = 0; i < plan.toEmbed.length; i += BATCH) {
      const part = await embed(plan.toEmbed.slice(i, i + BATCH).map((t) => embedText(t.doc)));
      vecs.push(...part);
    }
  }
  const tx = db.transaction(() => {
    const del = db.prepare('DELETE FROM search_vec WHERE id = ?');
    for (const id of plan.toDelete) del.run(id);
    const upd = db.prepare('UPDATE search_vec SET title=?,url=?,body=?,vec=?,dim=?,hash=? WHERE id=?');
    const ins = db.prepare('INSERT INTO search_vec(kind,ref,title,url,body,vec,dim,hash) VALUES (?,?,?,?,?,?,?,?)');
    plan.toEmbed.forEach((t, i) => {
      const blob = floatsToBlob(vecs[i]);
      if (t.oldId != null) upd.run(t.doc.title, t.doc.url, t.doc.body.slice(0, 500), blob, vecs[i].length, t.hash, t.oldId);
      else ins.run(t.doc.kind, t.doc.ref, t.doc.title, t.doc.url, t.doc.body.slice(0, 500), blob, vecs[i].length, t.hash);
    });
  });
  tx();
  vecCaches.delete(db);
  return plan.total;
}

function vectorCacheToken(db: DB): string {
  const dataVersion = Number(db.pragma('data_version', { simple: true }));
  let reindexAt = '';
  try {
    const row = db.prepare("SELECT v FROM index_state WHERE k='search_reindex_at'").get() as { v: string } | undefined;
    reindexAt = row?.v ?? '';
  } catch {
    // Pre-index-state databases still use the SQLite connection data version.
  }
  return String(dataVersion) + ':' + reindexAt;
}

function loadVecCache(db: DB): VecIndex {
  const token = vectorCacheToken(db);
  const cached = vecCaches.get(db);
  if (cached?.token === token) return cached.index;
  ensureVecTable(db);
  const rows = db.prepare('SELECT kind,ref,title,url,body,vec FROM search_vec').all() as Array<Record<string, unknown>>;
  const index = buildVecIndex(
    rows.map((r) => ({
      kind: nz(r.kind) as SearchDoc['kind'],
      ref: nz(r.ref),
      title: nz(r.title),
      url: (r.url as string) || null,
      body: nz(r.body),
      vec: blobToFloats(r.vec as Buffer),
    })),
  );
  vecCaches.set(db, { token, index });
  return index;
}

/** 单次向量扫描分块让出事件循环的块大小（保持 HTTP/定时器在长语料检索期间仍响应）。 */
const VEC_SCAN_CHUNK = 2000;

export async function vectorSearch(db: DB, q: string, kind: string, limit: number): Promise<SearchHit[]> {
  // The publisher clears this only after both FTS and vectors are current.
  if (isSearchDirty(db)) return [];
  if (!hasSearchTable(db, 'search_vec')) return [];
  const embed = await getEmbedder();
  if (!embed) return [];
  const idx = loadVecCache(db);
  if (!idx.n) return [];
  const [qv] = await embed([q]);
  if (!qv) return [];
  const qn = l2norm(qv, qv.length);
  if (qn === 0) return [];
  // 分块扫描：每块之间 setImmediate 让出，避免万级语料的同步点积卡住事件循环。
  const scored: SearchHit[] = [];
  for (let s = 0; s < idx.n; s += VEC_SCAN_CHUNK) {
    const e = Math.min(idx.n, s + VEC_SCAN_CHUNK);
    for (let i = s; i < e; i++) {
      const meta = idx.metas[i];
      if (kind && kind !== 'all' && meta.kind !== kind) continue;
      if (idx.norms[i] === 0) continue;
      scored.push({ ...meta, body: meta.body.slice(0, 300), score: cosineAt(idx, qv, qn, i) });
    }
    if (e < idx.n) await new Promise((r) => setImmediate(r));
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/** 索引统计（前端展示是否已建、覆盖多少文档）。 */
export function indexStats(db: DB): { fts: number; vec: number } {
  const fts = hasSearchTable(db, 'search_fts')
    ? (db.prepare('SELECT COUNT(*) c FROM search_fts').get() as { c: number }).c
    : 0;
  const vec = hasSearchTable(db, 'search_vec')
    ? (db.prepare('SELECT COUNT(*) c FROM search_vec').get() as { c: number }).c
    : 0;
  return { fts, vec };
}

/** 全量重建关键词 + 向量索引。 */
export async function reindexAll(db: DB): Promise<{ fts: number; vec: number }> {
  const docs = collectDocs(db);
  const fts = rebuildFts(db, docs);
  const vec = await rebuildVec(db, docs);
  return { fts, vec };
}
