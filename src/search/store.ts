import type Database from 'better-sqlite3';
import { makeBgeEmbedder, cosineSim, type Embedder } from '../frontier/semantic.js';

type DB = InstanceType<typeof Database>;

/** 统一检索文档：四类导航 + 页面摘要 + GitHub 摘要都归一到这个结构建索引。 */
export interface SearchDoc {
  kind: 'software' | 'protocol' | 'asset' | 'aggregator' | 'page' | 'github';
  ref: string; // 归属实体/实例/页面主键，供前端回链
  title: string;
  body: string;
  url: string | null;
}

export interface SearchHit extends SearchDoc {
  score: number; // 关键词=bm25 归一；向量=余弦(0~1)
}

/** 建索引时纳入 page_extractions 的最低相关度（与抽取闸门一致）。 */
const PAGE_MIN_RELEVANCE = 0.5;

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

  const sw = db
    .prepare(
      `SELECT entity_id, canonical, category, aliases, description, vendor_or_org, repo_url, homepage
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
        nz(r.repo_url),
        nz(r.homepage),
      ]
        .filter(Boolean)
        .join(' '),
      url: nz(r.homepage) || nz(r.repo_url) || null,
    });
  }

  const pr = db
    .prepare(`SELECT entity_id, canonical, category, aliases, description FROM entities WHERE kind='protocol'`)
    .all() as Array<Record<string, unknown>>;
  for (const r of pr) {
    docs.push({
      kind: 'protocol',
      ref: nz(r.entity_id),
      title: nz(r.canonical),
      body: [nz(r.canonical), nz(r.category), jsonList(r.aliases), nz(r.description)].filter(Boolean).join(' '),
      url: null,
    });
  }

  const as = db
    .prepare(
      `SELECT instance_id, software, url, host, port, ip, version, operator, location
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
      ]
        .filter(Boolean)
        .join(' '),
      url: nz(r.url) || null,
    });
  }

  const ag = db
    .prepare(`SELECT url_hash, url, domain, agg_type, lists_software FROM aggregators`)
    .all() as Array<Record<string, unknown>>;
  for (const r of ag) {
    docs.push({
      kind: 'aggregator',
      ref: nz(r.url_hash),
      title: nz(r.domain) || nz(r.url),
      body: [nz(r.domain), nz(r.agg_type), jsonList(r.lists_software), nz(r.url)].filter(Boolean).join(' '),
      url: nz(r.url) || null,
    });
  }

  const pg = db
    .prepare(
      `SELECT e.url_hash, e.summary, e.primary_topic, e.keywords_json, p.url
       FROM page_extractions e LEFT JOIN pages p ON p.url_hash = e.url_hash
       WHERE e.relevance >= ? AND e.summary IS NOT NULL AND trim(e.summary) <> ''`,
    )
    .all(PAGE_MIN_RELEVANCE) as Array<Record<string, unknown>>;
  for (const r of pg) {
    docs.push({
      kind: 'page',
      ref: nz(r.url_hash),
      title: nz(r.primary_topic) || nz(r.summary).slice(0, 60),
      body: [nz(r.summary), nz(r.primary_topic), jsonList(r.keywords_json)].filter(Boolean).join(' '),
      url: nz(r.url) || null,
    });
  }

  // GitHub 摘要（功能3 产出）；表不存在时静默跳过。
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
        kind: 'github',
        ref: nz(r.entity_id),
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
  ensureFts(db);
  const match = toFtsQuery(q);
  if (!match) return [];
  const kindClause = kind && kind !== 'all' ? ' AND kind = ?' : '';
  const sql = `SELECT kind, ref, title, body, url, bm25(search_fts) AS rank
     FROM search_fts WHERE search_fts MATCH ?${kindClause}
     ORDER BY rank LIMIT ?`;
  const params: Array<string | number> = kindClause ? [match, kind, limit] : [match, limit];
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  // bm25 越小越相关；映射到 0~1 便于前端展示。
  return rows.map((r) => ({
    kind: nz(r.kind) as SearchDoc['kind'],
    ref: nz(r.ref),
    title: nz(r.title),
    body: nz(r.body).slice(0, 300),
    url: (r.url as string) || null,
    score: 1 / (1 + Math.max(0, Number(r.rank))),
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

// 向量索引内存缓存：首次查询从库加载，reindex 后失效。
let vecCache: { docs: Array<Omit<SearchDoc, 'body'> & { body: string }>; vecs: number[][] } | null = null;

export async function rebuildVec(db: DB, docs: SearchDoc[]): Promise<number> {
  const embed = await getEmbedder();
  if (!embed) throw new Error('BGE embedder 不可用，无法建向量索引');
  ensureVecTable(db);
  const texts = docs.map((d) => (d.title + ' ' + d.body).slice(0, EMBED_BODY_MAX));
  const vecs: number[][] = [];
  const BATCH = 64;
  for (let i = 0; i < texts.length; i += BATCH) {
    const part = await embed(texts.slice(i, i + BATCH));
    vecs.push(...part);
  }
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM search_vec').run();
    const ins = db.prepare('INSERT INTO search_vec(kind,ref,title,url,body,vec,dim) VALUES (?,?,?,?,?,?,?)');
    docs.forEach((d, i) => ins.run(d.kind, d.ref, d.title, d.url, d.body.slice(0, 500), floatsToBlob(vecs[i]), vecs[i].length));
  });
  tx();
  vecCache = null;
  return docs.length;
}

function loadVecCache(db: DB): { docs: Array<SearchDoc>; vecs: number[][] } {
  if (vecCache) return vecCache as { docs: SearchDoc[]; vecs: number[][] };
  ensureVecTable(db);
  const rows = db.prepare('SELECT kind,ref,title,url,body,vec FROM search_vec').all() as Array<Record<string, unknown>>;
  const docs: SearchDoc[] = [];
  const vecs: number[][] = [];
  for (const r of rows) {
    docs.push({
      kind: nz(r.kind) as SearchDoc['kind'],
      ref: nz(r.ref),
      title: nz(r.title),
      body: nz(r.body),
      url: (r.url as string) || null,
    });
    vecs.push(blobToFloats(r.vec as Buffer));
  }
  vecCache = { docs, vecs };
  return vecCache as { docs: SearchDoc[]; vecs: number[][] };
}

export async function vectorSearch(db: DB, q: string, kind: string, limit: number): Promise<SearchHit[]> {
  const embed = await getEmbedder();
  if (!embed) return [];
  const cache = loadVecCache(db);
  if (!cache.vecs.length) return [];
  const [qv] = await embed([q]);
  if (!qv) return [];
  const scored: SearchHit[] = [];
  for (let i = 0; i < cache.docs.length; i++) {
    const d = cache.docs[i];
    if (kind && kind !== 'all' && d.kind !== kind) continue;
    scored.push({ ...d, body: d.body.slice(0, 300), score: (cosineSim(qv, cache.vecs[i]) + 1) / 2 });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/** 索引统计（前端展示是否已建、覆盖多少文档）。 */
export function indexStats(db: DB): { fts: number; vec: number } {
  ensureFts(db);
  ensureVecTable(db);
  const fts = (db.prepare('SELECT COUNT(*) c FROM search_fts').get() as { c: number }).c;
  const vec = (db.prepare('SELECT COUNT(*) c FROM search_vec').get() as { c: number }).c;
  return { fts, vec };
}

/** 全量重建关键词 + 向量索引。 */
export async function reindexAll(db: DB): Promise<{ fts: number; vec: number }> {
  const docs = collectDocs(db);
  const fts = rebuildFts(db, docs);
  const vec = await rebuildVec(db, docs);
  return { fts, vec };
}
