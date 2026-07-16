import Database from 'better-sqlite3';
import { normalizeEntityName } from '../taxonomy.js';
import { MIN_BODY_CHARS } from '../runtime-constants.js';

type DB = InstanceType<typeof Database>;

/** 「活体正文页」谓词：状态 ok 且正文非空、长度达标。多处查询共用，避免各自维护走样。阈值走绑定参数。 */
const LIVE_PAGE = "p.status='ok' AND p.text_len >= @min_body";

export interface RawRow {
  url_hash: string;
  domain: string | null;
  title: string | null;
  text: string | null;
  provider: string;
  is_asset: number;
  asset_type: string | null;
  is_discovery: number;
  discovery_type: string | null;
  role: string | null;
  entity_name: string | null;
  is_disagreement?: number | null;
}

interface PairedRawRow {
  url_hash: string;
  url: string;
  domain: string | null;
  title: string | null;
  text: string | null;
  g_is_asset: number;
  g_asset_type: string | null;
  g_is_discovery: number;
  g_discovery_type: string | null;
  g_role: string | null;
  g_entity_name: string | null;
  d_is_asset: number;
  d_asset_type: string | null;
  d_is_discovery: number;
  d_discovery_type: string | null;
  d_role: string | null;
  d_entity_name: string | null;
}

export interface DisagreementRow {
  id: string;
  url: string;
  domain: string;
  title: string;
  text: string;
  differing_fields: string[];
  glm: Record<string, boolean | string | null>;
  deepseek: Record<string, boolean | string | null>;
}


export interface DatasetSelection {
  raw: RawRow[];
  disagreements: DisagreementRow[];
  comparisonProvider: boolean;
}

export function loadDatasetSelection(
  dbPath: string,
  provider: string,
  limit: number,
): DatasetSelection {
  const db = new Database(dbPath, { readonly: true }) as DB;
  try {
    db.pragma('busy_timeout = 5000'); // WAL checkpoint 瞬间可能撞锁

    db.function('normalize_entity_name', { deterministic: true }, normalizeEntityName);
    // LIMIT 也走绑定参数；SQLite 的 LIMIT -1 表示不限。
    const limitSql = 'LIMIT @lim';
    const lim = limit > 0 ? limit : -1;
    const comparisonProvider = provider === 'deepseek-with-disagreement';
    const raw = provider === 'consensus'
      ? db.prepare(
        `SELECT p.url_hash, p.domain, p.title, p.text, 'consensus' AS provider,
                g.is_asset, g.asset_type, g.is_discovery, g.discovery_type, g.role,
                CASE WHEN normalize_entity_name(g.entity_name) = normalize_entity_name(d.entity_name)
                     THEN g.entity_name ELSE NULL END AS entity_name
         FROM pages p
         JOIN page_labels g ON g.url_hash=p.url_hash AND g.provider='glm-5.2'
         JOIN page_labels d ON d.url_hash=p.url_hash AND d.provider='deepseek-pro'
         WHERE g.is_asset=d.is_asset
           AND COALESCE(g.asset_type, '')=COALESCE(d.asset_type, '')
           AND g.is_discovery=d.is_discovery
           AND COALESCE(g.discovery_type, '')=COALESCE(d.discovery_type, '')
           AND COALESCE(g.role, '')=COALESCE(d.role, '')
           AND ${LIVE_PAGE}
         ORDER BY p.url_hash ${limitSql}`,
      ).all({ min_body: MIN_BODY_CHARS, lim }) as RawRow[]
      : comparisonProvider
        ? db.prepare(
          `SELECT p.url_hash, p.domain, p.title, p.text,
                  'deepseek-with-disagreement' AS provider,
                  d.is_asset, d.asset_type, d.is_discovery, d.discovery_type,
                  d.role, d.entity_name,
                  CASE
                    WHEN g.url_hash IS NOT NULL
                     AND g.is_asset=d.is_asset
                     AND COALESCE(g.asset_type, '')=COALESCE(d.asset_type, '')
                     AND g.is_discovery=d.is_discovery
                     AND COALESCE(g.discovery_type, '')=COALESCE(d.discovery_type, '')
                     AND COALESCE(g.role, '')=COALESCE(d.role, '')
                    THEN 0 ELSE 1
                  END AS is_disagreement
           FROM pages p
           JOIN page_labels d ON d.url_hash=p.url_hash AND d.provider='deepseek-pro'
           LEFT JOIN page_labels g ON g.url_hash=p.url_hash AND g.provider='glm-5.2'
           WHERE ${LIVE_PAGE}
           ORDER BY p.url_hash ${limitSql}`,
        ).all({ min_body: MIN_BODY_CHARS, lim }) as RawRow[]
      : db.prepare(
        `SELECT p.url_hash, p.domain, p.title, p.text, l.provider,
                l.is_asset, l.asset_type, l.is_discovery, l.discovery_type, l.role, l.entity_name
         FROM page_labels l JOIN pages p ON p.url_hash = l.url_hash
         WHERE l.provider = @provider AND ${LIVE_PAGE}
         ORDER BY p.url_hash ${limitSql}`,
      ).all({ provider, min_body: MIN_BODY_CHARS, lim }) as RawRow[];
    const disagreements: DisagreementRow[] = provider === 'consensus'
      ? (db.prepare(
        `SELECT p.url_hash, p.url, p.domain, p.title, p.text,
                g.is_asset g_is_asset, g.asset_type g_asset_type,
                g.is_discovery g_is_discovery, g.discovery_type g_discovery_type,
                g.role g_role, g.entity_name g_entity_name,
                d.is_asset d_is_asset, d.asset_type d_asset_type,
                d.is_discovery d_is_discovery, d.discovery_type d_discovery_type,
                d.role d_role, d.entity_name d_entity_name
         FROM pages p
         JOIN page_labels g ON g.url_hash=p.url_hash AND g.provider='glm-5.2'
         JOIN page_labels d ON d.url_hash=p.url_hash AND d.provider='deepseek-pro'
         WHERE ${LIVE_PAGE}
         ORDER BY p.url_hash`,
      ).all({ min_body: MIN_BODY_CHARS }) as PairedRawRow[]).flatMap((row) => {
        const glm = {
          is_asset: Boolean(row.g_is_asset),
          asset_type: row.g_asset_type,
          is_discovery: Boolean(row.g_is_discovery),
          discovery_type: row.g_discovery_type,
          role: row.g_role,
          entity_name: row.g_entity_name,
        };
        const deepseek = {
          is_asset: Boolean(row.d_is_asset),
          asset_type: row.d_asset_type,
          is_discovery: Boolean(row.d_is_discovery),
          discovery_type: row.d_discovery_type,
          role: row.d_role,
          entity_name: row.d_entity_name,
        };
        const differingFields = [
          ...(glm.is_asset === deepseek.is_asset ? [] : ['is_asset']),
          ...(glm.asset_type === deepseek.asset_type ? [] : ['asset_type']),
          ...(glm.is_discovery === deepseek.is_discovery ? [] : ['is_discovery']),
          ...(glm.discovery_type === deepseek.discovery_type ? [] : ['discovery_type']),
          ...(glm.role === deepseek.role ? [] : ['role']),
          ...(normalizeEntityName(glm.entity_name) === normalizeEntityName(deepseek.entity_name) ? [] : ['entity_name']),
        ];
        return differingFields.length ? [{
          id: row.url_hash,
          url: row.url,
          domain: row.domain ?? '',
          title: row.title ?? '',
          text: row.text ?? '',
          differing_fields: differingFields,
          glm,
          deepseek,
        }] : [];
      })
      : [];
    return { raw, disagreements, comparisonProvider };
  } finally {
    db.close();
  }
}
