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

-- 网页分类标签（deepseek-v4-pro 打标，见 src/classify.ts）
CREATE TABLE IF NOT EXISTS page_labels (
  url_hash TEXT PRIMARY KEY,
  keep TEXT,                       -- keep | drop_lowinfo | drop_offtopic | borderline
  qwl_layers TEXT,                 -- JSON 数组：器/网/链/云
  role TEXT,                       -- vendor|distributor|network_platform|...
  seed_value TEXT,                 -- hub | entity | mention | dead_end
  signal_domains TEXT,             -- JSON 数组：信号/传感类别
  entity_name TEXT,
  confidence REAL,
  evidence TEXT,
  model TEXT,
  labeled_at TEXT,
  raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_labels_keep ON page_labels(keep);
CREATE INDEX IF NOT EXISTS idx_labels_seed ON page_labels(seed_value);

-- 域名级分类（由 page_labels 聚合而来，见 src/classify.ts 的 rollup）
CREATE TABLE IF NOT EXISTS domain_labels (
  domain TEXT PRIMARY KEY,
  pages INTEGER,                   -- 已打标页数
  keep TEXT,                       -- 域名级 keep（有一页 keep 即 keep）
  qwl_layers TEXT,                 -- JSON 数组：并集
  role TEXT,                       -- 多数页的角色
  seed_value TEXT,                 -- 最高优先级 hub>entity>mention>dead_end
  signal_domains TEXT,             -- JSON 数组：并集
  entity_names TEXT,               -- JSON 数组：去重实体名
  avg_confidence REAL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dlabels_keep ON domain_labels(keep);
CREATE INDEX IF NOT EXISTS idx_dlabels_seed ON domain_labels(seed_value);
