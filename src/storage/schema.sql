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

-- 聚焦爬虫待爬队列（frontier）。抓取与"找更多"解耦：所有来源(外链/种子/目录/测绘)都入这里，
-- 由调度器按 priority 出队。见 docs/聚焦爬虫-外链扩展-方案.md。
CREATE TABLE IF NOT EXISTS crawl_frontier (
  url_hash    TEXT PRIMARY KEY,     -- normalizeUrl 后 urlHash
  url         TEXT NOT NULL,
  domain      TEXT,
  priority    REAL NOT NULL,        -- 融合评分（见 src/frontier/scorer.ts）
  depth       INTEGER NOT NULL DEFAULT 0,   -- 距最初种子的跳数
  tunnel_hops INTEGER NOT NULL DEFAULT 0,   -- 连续穿隧(经不相关页)跳数，见 tunneling
  source      TEXT NOT NULL,        -- seed | outlink | directory | survey
  parent_hash TEXT,                 -- 来源父页 url_hash
  status      TEXT NOT NULL DEFAULT 'queued', -- queued | fetching | done | skipped | blocked
  score_json  TEXT,                 -- 各路子分，便于调参/审计
  enqueued_at TEXT,
  updated_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_frontier_dispatch ON crawl_frontier(status, priority DESC);
CREATE INDEX IF NOT EXISTS idx_frontier_domain   ON crawl_frontier(domain, status);

-- 有价值页(is_asset∨is_discovery)的 deepseek-v4-flash 结构化抽取。见 docs 方案 §9.1。
CREATE TABLE IF NOT EXISTS page_extractions (
  url_hash              TEXT PRIMARY KEY,
  summary               TEXT,
  primary_topic         TEXT,
  language              TEXT,
  assets_json           TEXT,          -- JSON 数组：相关资产/实例/软件
  discovery_json        TEXT,          -- JSON 对象：涉及的软件/实现/业务/协议
  related_urls_json     TEXT,          -- JSON 数组：回灌 frontier 的相关链接
  keywords_json         TEXT,          -- JSON 数组
  extraction_confidence REAL,
  model                 TEXT,
  extracted_at          TEXT
);

-- 全局实体注册表：软件/实现/协议/硬件/组织/服务/产品的唯一 canonical 条目。见 §9.2。
CREATE TABLE IF NOT EXISTS entities (
  entity_id       TEXT PRIMARY KEY,    -- canonical 归一后的稳定 id
  canonical       TEXT NOT NULL,       -- 规范名（KiwiSDR）
  kind            TEXT NOT NULL,       -- software|implementation|protocol|hardware|org|service|product
  layer           TEXT,                -- 器|网|链|云
  aliases         TEXT,                -- JSON 数组：已知别名/写法
  description     TEXT,
  homepage        TEXT,
  vendor_or_org   TEXT,
  favicon_hash    TEXT,                -- 供互联网测绘（FOFA/Shodan）
  instance_count  INTEGER DEFAULT 0,
  mention_count   INTEGER DEFAULT 0,
  needs_review    INTEGER DEFAULT 0,   -- 低置信/歧义新建，待人工确认
  first_seen_page TEXT,
  updated_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);

CREATE TABLE IF NOT EXISTS entity_aliases (   -- surface → entity_id，实体归并用
  alias_norm TEXT PRIMARY KEY,               -- normalizeEntityName 后的键
  entity_id  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_entities (    -- 页 ↔ 实体 多对多
  url_hash     TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  kind         TEXT,
  role_in_page TEXT,
  confidence   REAL,
  PRIMARY KEY (url_hash, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_page_entities_entity ON page_entities(entity_id);

CREATE TABLE IF NOT EXISTS asset_instances (  -- 具体活体实例（隶属某软件实体）
  instance_id   TEXT PRIMARY KEY,
  entity_id     TEXT,
  url           TEXT,
  host          TEXT,
  location      TEXT,
  freq_bands    TEXT,                  -- JSON 数组
  online_status TEXT,
  source        TEXT,                  -- extract|directory|survey
  first_seen    TEXT,
  updated_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_asset_instances_entity ON asset_instances(entity_id);

-- 每轮 focus-crawl 结束落一行运行指标，供跨轮对比/趋势/看板（见 src/crawl/metrics-store.ts、src/report.ts）。
CREATE TABLE IF NOT EXISTS crawl_runs (
  run_id            TEXT PRIMARY KEY,
  mode              TEXT NOT NULL,       -- focused | bfs
  started_at        TEXT NOT NULL,
  finished_at       TEXT NOT NULL,
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  seeds             INTEGER NOT NULL DEFAULT 0,
  max_pages         INTEGER NOT NULL DEFAULT 0,
  fetched           INTEGER NOT NULL DEFAULT 0,
  ok                INTEGER NOT NULL DEFAULT 0,
  keep              INTEGER NOT NULL DEFAULT 0,
  asset             INTEGER NOT NULL DEFAULT 0,
  discovery         INTEGER NOT NULL DEFAULT 0,
  enqueued          INTEGER NOT NULL DEFAULT 0,
  blocked           INTEGER NOT NULL DEFAULT 0,
  skipped           INTEGER NOT NULL DEFAULT 0,
  harvest_rate      REAL NOT NULL DEFAULT 0,
  keep_by_source_json TEXT,             -- JSON: {seed:n, outlink:n, ...}
  by_depth_json     TEXT,               -- JSON: {"0":{fetched,keep}, ...}
  note              TEXT                 -- 运行配置摘要（分类器/语义/robots）
);
CREATE INDEX IF NOT EXISTS idx_crawl_runs_started ON crawl_runs(started_at DESC);
