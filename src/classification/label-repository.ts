import Database from 'better-sqlite3';
import type { LabelProvider } from '../llm.js';
import type { PageLabel } from '../taxonomy.js';
import type { LinkInfo } from './prompt.js';

type DB = InstanceType<typeof Database>;
type Statement = ReturnType<DB['prepare']>;

export interface ClassificationPage {
  url_hash: string;
  url: string;
  domain: string | null;
  title: string | null;
  /** trim 后正文长度（列表阶段不拉大正文，用它判空页）。 */
  text_len: number;
}

export interface PageSelection {
  redo: boolean;
  random: boolean;
  limit: number;
}

export class LabelRepository {
  private readonly upsert: Statement;
  private readonly countLinks: Statement;
  private readonly linkAnchors: Statement;
  private readonly textStmt: Statement;

  constructor(private readonly db: DB) {
    this.textStmt = db.prepare('SELECT text FROM pages WHERE url_hash = ?');
    this.upsert = db.prepare(
      `INSERT INTO page_labels (url_hash, provider, is_asset, asset_type, is_discovery, discovery_type,
                                role, entity_name, confidence, evidence, model, labeled_at, raw_json)
       VALUES (@url_hash, @provider, @is_asset, @asset_type, @is_discovery, @discovery_type,
               @role, @entity_name, @confidence, @evidence, @model, @labeled_at, @raw_json)
       ON CONFLICT(url_hash, provider) DO UPDATE SET
         is_asset=excluded.is_asset, asset_type=excluded.asset_type,
         is_discovery=excluded.is_discovery, discovery_type=excluded.discovery_type,
         role=excluded.role, entity_name=excluded.entity_name, confidence=excluded.confidence,
         evidence=excluded.evidence, model=excluded.model, labeled_at=excluded.labeled_at,
         raw_json=excluded.raw_json`,
    );
    this.countLinks = db.prepare(
      'SELECT COUNT(*) c FROM links WHERE from_url_hash = ?',
    );
    this.linkAnchors = db.prepare(
      "SELECT anchor FROM links WHERE from_url_hash = ? AND anchor IS NOT NULL AND TRIM(anchor) <> '' LIMIT 12",
    );
  }

  selectPages(
    provider: LabelProvider,
    selection: PageSelection,
  ): ClassificationPage[] {
    const where = selection.redo ? '1=1' : 'l.url_hash IS NULL';
    const order = selection.random ? 'RANDOM()' : 'p.fetched_at DESC';
    // LIMIT 走绑定参数；SQLite 的 LIMIT -1 表示不限。
    const lim = selection.limit > 0 ? selection.limit : -1;
    // 不拉 text 大列：全量选页时内存只存元数据，正文由 worker 按页惰性加载（textOf）。
    return this.db.prepare(
      `SELECT p.url_hash, p.url, p.domain, p.title, p.text_len
       FROM pages p
       LEFT JOIN page_labels l
         ON l.url_hash = p.url_hash AND l.provider = @provider
       WHERE ${where}
       ORDER BY ${order} LIMIT @lim`,
    ).all({ provider, lim }) as ClassificationPage[];
  }

  /** 按页取正文（分类 worker 惰性加载，避免 selectPages 一次性把全库正文读进内存）。 */
  textOf(urlHash: string): string | null {
    return (this.textStmt.get(urlHash) as { text: string | null } | undefined)?.text ?? null;
  }

  linksFor(urlHash: string): LinkInfo {
    return {
      count: (this.countLinks.get(urlHash) as { c: number }).c,
      anchors: (
        this.linkAnchors.all(urlHash) as Array<{ anchor: string }>
      ).map((row) => row.anchor),
    };
  }

  saveLabel(
    page: ClassificationPage,
    provider: LabelProvider,
    model: string,
    label: PageLabel,
    rawJson: string,
    labeledAt = new Date().toISOString(),
  ): void {
    this.upsert.run({
      url_hash: page.url_hash,
      provider,
      is_asset: label.is_asset ? 1 : 0,
      asset_type: label.asset_type,
      is_discovery: label.is_discovery ? 1 : 0,
      discovery_type: label.discovery_type,
      role: label.role,
      entity_name: label.entity_name,
      confidence: label.confidence,
      evidence: label.evidence,
      model,
      labeled_at: labeledAt,
      raw_json: rawJson,
    });
  }
}
