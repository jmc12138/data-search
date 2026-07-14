PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;

CREATE TABLE IF NOT EXISTS pages (
  url_hash TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  normalized_url TEXT NOT NULL,
  domain TEXT,
  final_url TEXT,
  status TEXT NOT NULL,            -- ok | skipped
  skip_reason TEXT,
  http_status INTEGER,
  content_type TEXT,
  raw_html_path TEXT,
  title TEXT,
  text TEXT,
  fetched_at TEXT NOT NULL,
  content_hash TEXT,
  fetch_count INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS links (
  from_url_hash TEXT NOT NULL,
  to_url TEXT NOT NULL,
  anchor TEXT,
  rel TEXT,
  weight REAL DEFAULT 0,
  PRIMARY KEY (from_url_hash, to_url)
);

-- 网页分类标签。相同页面按 provider 分别保存，供双模型比较与共识数据集使用。
CREATE TABLE IF NOT EXISTS page_labels (
  url_hash TEXT NOT NULL,
  provider TEXT NOT NULL,
  is_asset INTEGER NOT NULL,
  asset_type TEXT,
  is_discovery INTEGER NOT NULL,
  discovery_type TEXT,
  role TEXT,
  entity_name TEXT,
  confidence REAL,
  evidence TEXT,
  model TEXT,
  labeled_at TEXT,
  raw_json TEXT,
  PRIMARY KEY (url_hash, provider)
);
CREATE INDEX IF NOT EXISTS idx_page_labels_provider ON page_labels(provider);
CREATE INDEX IF NOT EXISTS idx_page_labels_asset ON page_labels(provider, is_asset);
CREATE INDEX IF NOT EXISTS idx_page_labels_discovery ON page_labels(provider, is_discovery);

-- 域名级分类（由 page_labels 聚合而来，见 src/classify.ts 的 rollup）
CREATE TABLE IF NOT EXISTS domain_labels (
  domain TEXT NOT NULL,
  provider TEXT NOT NULL,
  pages INTEGER,                   -- 已打标页数
  is_asset INTEGER,                -- 任一页面为 true 即 true
  asset_types TEXT,                -- JSON 数组：去重并集
  is_discovery INTEGER,            -- 任一页面为 true 即 true
  discovery_types TEXT,            -- JSON 数组：去重并集
  role_types TEXT,                 -- JSON 数组：去重并集
  entity_names TEXT,               -- JSON 数组：去重并集
  avg_confidence REAL,
  updated_at TEXT,
  PRIMARY KEY (domain, provider)
);
CREATE INDEX IF NOT EXISTS idx_domain_labels_provider ON domain_labels(provider);
