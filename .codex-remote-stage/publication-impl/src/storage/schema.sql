PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=5000;   -- 四条流水线可并行写同一库，撞锁时自动等待而非报错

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
  fetch_count INTEGER DEFAULT 1,
  text_len INTEGER NOT NULL DEFAULT 0    -- trim 后正文长度（触发器维护），避免查询时 length(trim(text)) 全表扫
);
CREATE INDEX IF NOT EXISTS idx_pages_fetched_at ON pages(fetched_at DESC);
CREATE INDEX IF NOT EXISTS idx_pages_domain ON pages(domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pages_status_textlen ON pages(status, text_len);

-- text_len 由触发器统一维护（写入方无需各自计算，口径唯一：length(trim(text))）。
CREATE TRIGGER IF NOT EXISTS trg_pages_text_len_ins AFTER INSERT ON pages
BEGIN
  UPDATE pages SET text_len = length(trim(COALESCE(NEW.text, ''))) WHERE url_hash = NEW.url_hash;
END;
CREATE TRIGGER IF NOT EXISTS trg_pages_text_len_upd AFTER UPDATE OF text ON pages
BEGIN
  UPDATE pages SET text_len = length(trim(COALESCE(NEW.text, ''))) WHERE url_hash = NEW.url_hash;
END;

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
  source      TEXT NOT NULL,        -- seed | outlink | directory | survey | search | related
  parent_hash TEXT,                 -- 来源父页 url_hash
  status      TEXT NOT NULL DEFAULT 'queued', -- queued | fetching | done | skipped | blocked | failed
  score_json  TEXT,                 -- 各路子分，便于调参/审计
  enqueued_at TEXT,
  updated_at  TEXT,
  attempt_count     INTEGER NOT NULL DEFAULT 0,
  next_attempt_at   TEXT,
  last_run_id       TEXT,
  last_error_stage  TEXT,
  last_error_code   TEXT,
  last_error_message TEXT,
  last_error_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_frontier_dispatch2 ON crawl_frontier(status, priority DESC, depth ASC);
CREATE INDEX IF NOT EXISTS idx_frontier_fifo     ON crawl_frontier(status, enqueued_at ASC);
CREATE INDEX IF NOT EXISTS idx_frontier_domain   ON crawl_frontier(domain, status);
CREATE INDEX IF NOT EXISTS idx_frontier_retry_dispatch ON crawl_frontier(status, next_attempt_at, priority DESC, depth ASC);

-- 每个 URL 每次领取后的 append-only 尝试历史；frontier 保存当前状态，本表保存追踪证据。
CREATE TABLE IF NOT EXISTS crawl_attempts (
  attempt_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id       TEXT NOT NULL,
  url_hash     TEXT NOT NULL,
  domain       TEXT,
  attempt_no   INTEGER NOT NULL,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  outcome      TEXT,
  stage        TEXT,
  error_code   TEXT,
  error_message TEXT,
  duration_ms  INTEGER,
  http_status  INTEGER,
  UNIQUE(run_id, url_hash, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_crawl_attempts_run ON crawl_attempts(run_id, started_at);
CREATE INDEX IF NOT EXISTS idx_crawl_attempts_error ON crawl_attempts(stage, error_code);

-- 有价值页(is_asset∨is_discovery)的 deepseek-v4-flash 结构化抽取。见 docs 方案 §9.1。
CREATE TABLE IF NOT EXISTS page_extractions (
  url_hash              TEXT PRIMARY KEY,
  page_class            TEXT,          -- software|asset_instance|aggregator|protocol|mixed|other
  relevance             REAL,          -- 领域相关度 0-1（<阈值只留记录不建实体）
  summary               TEXT,
  primary_topic         TEXT,
  language              TEXT,
  software_json         TEXT,          -- JSON 数组：① 软件(代码)
  protocols_json        TEXT,          -- JSON 数组：② 协议
  assets_json           TEXT,          -- JSON 数组：③ 资产(可达实例)
  aggregator_json       TEXT,          -- JSON 对象：④ 聚合站
  discovery_json        TEXT,          -- 旧字段（保留兼容，新抽取写 null）
  primary_domain        TEXT,          -- 主领域 slug（domains.domain_id，见 src/domains.ts）
  domains_json          TEXT,          -- JSON 数组：本页命中的全部领域 slug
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
  kind            TEXT NOT NULL,       -- software|protocol（历史另有 hardware/org/service/product）
  layer           TEXT,                -- 器|网|链|云
  category        TEXT,                -- 软件: sdr_rx|decoder|framework… ；协议: 数字语音|数据链…
  canonical_norm  TEXT,                -- normalizeEntityName(canonical)，归并查询用（避免每次现算）
  norm_len        INTEGER,             -- length(canonical_norm)，编辑距离长度预筛用
  aliases         TEXT,                -- JSON 数组：已知别名/写法
  description     TEXT,
  purpose         TEXT,                -- 用途/作用（Q「这些数据/软件有什么用」溯源；由摘要管线回填）
  homepage        TEXT,
  vendor_or_org   TEXT,
  repo_url        TEXT,                -- 软件代码仓库
  license         TEXT,                -- 软件许可证
  lang            TEXT,                -- 软件主要编程语言
  favicon_hash    TEXT,                -- 供互联网测绘（FOFA/Shodan）
  first_batch_id  TEXT,                -- 首次发现该实体的爬取批次（crawl_batches.batch_id）
  instance_count  INTEGER DEFAULT 0,
  mention_count   INTEGER DEFAULT 0,
  needs_review    INTEGER DEFAULT 0,   -- 低置信/歧义新建，待人工确认
  first_seen_page TEXT,
  updated_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);
CREATE INDEX IF NOT EXISTS idx_entities_kind_len ON entities(kind, norm_len);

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
  entity_id     TEXT,                  -- 所属软件实体
  software      TEXT,                  -- 所属软件 canonical（冗余，便于直接查）
  url           TEXT,                  -- 可达端点 endpoint
  host          TEXT,
  port          INTEGER,
  ip            TEXT,
  version       TEXT,
  operator      TEXT,                  -- 运营者/呼号
  location      TEXT,
  lat           REAL,
  lon           REAL,
  freq_bands    TEXT,                  -- JSON 数组
  access        TEXT,                  -- open|login|unknown
  online_status TEXT,
  fp_title      TEXT,                  -- 测绘指纹：标题特征
  fp_favicon    TEXT,                  -- 测绘指纹：favicon hash
  fp_server     TEXT,                  -- 测绘指纹：Server/banner
  fp_path       TEXT,                  -- 测绘指纹：特征路径
  source        TEXT,                  -- extract|directory|survey
  domain_id     TEXT,                  -- 所属领域 slug（domains.domain_id）
  batch_id      TEXT,                  -- 发现该实例的爬取批次
  first_seen    TEXT,
  updated_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_asset_instances_entity ON asset_instances(entity_id);
CREATE INDEX IF NOT EXISTS idx_asset_instances_domain ON asset_instances(domain_id);

-- ④ 聚合站：列出大量实例的目录/地图/接收机列表/论坛（每页一行）。
CREATE TABLE IF NOT EXISTS aggregators (
  url_hash         TEXT PRIMARY KEY,
  url              TEXT,
  domain           TEXT,
  agg_type         TEXT,               -- receiver_list|map|directory|forum
  lists_software   TEXT,               -- JSON 数组：聚合哪些软件的实例
  listed_endpoints TEXT,               -- JSON 数组：本页直接看到的实例地址
  listed_count     INTEGER DEFAULT 0,
  evidence         TEXT,
  domain_id        TEXT,               -- 所属领域 slug（domains.domain_id）
  batch_id         TEXT,               -- 发现批次
  first_seen       TEXT,
  updated_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_aggregators_domain ON aggregators(domain);
CREATE INDEX IF NOT EXISTS idx_aggregators_domain_id ON aggregators(domain_id);

-- ===== 领域/主题维度（可扩展、支持层级、与 kind 正交）。见 src/domains.ts =====
CREATE TABLE IF NOT EXISTS domains (      -- 主题词表：加新领域只插数据、不改代码
  domain_id     TEXT PRIMARY KEY,        -- slug: satellite_sdr / underwater_acoustic / ...
  name_zh       TEXT NOT NULL,
  name_en       TEXT,
  parent_id     TEXT,                    -- 层级父域（如 hydrophone→underwater_acoustic）
  description   TEXT,
  keywords_json TEXT,                    -- 该域判定关键词（规则/回填/检索加权用）
  created_at    TEXT
);

CREATE TABLE IF NOT EXISTS entity_domains (  -- 实体 ↔ 领域 多对多（一个实体可属多个域）
  entity_id  TEXT NOT NULL,
  domain_id  TEXT NOT NULL,
  confidence REAL,
  source     TEXT,                          -- extract | rule | manual
  first_seen TEXT,
  PRIMARY KEY (entity_id, domain_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_domains_domain ON entity_domains(domain_id);

-- ===== 通用关系图：一张边表表达任意实体间关联（"用关系表建图"）。=====
-- 加新关系类型只插数据、不改表结构；聚合站→软件→实例→领域 等多跳都靠它一条 JOIN 打通。
-- 节点用 (kind,id) 二元组标识：aggregator=域名 / entity=entity_id / asset=instance_id / domain=domain_id。
-- 由 src/storage/edges.ts 的 rebuildBackfillEdges() 从既有各表幂等回填（source='backfill'）。
CREATE TABLE IF NOT EXISTS edges (
  src_kind   TEXT NOT NULL,          -- aggregator | entity | asset | domain
  src_id     TEXT NOT NULL,
  rel        TEXT NOT NULL,          -- lists_software | instance_of | in_domain | aggregates ...
  dst_kind   TEXT NOT NULL,
  dst_id     TEXT NOT NULL,
  confidence REAL,
  source     TEXT,                   -- backfill | extract | manual
  first_seen TEXT,
  PRIMARY KEY (src_kind, src_id, rel, dst_kind, dst_id)
);
CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_kind, src_id, rel);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_kind, dst_id, rel);

CREATE TABLE IF NOT EXISTS categories (      -- 每个 (kind, domain) 的分类词表；加领域=插数据
  kind          TEXT NOT NULL,             -- software | protocol | hardware
  domain_id     TEXT,                       -- NULL=通用
  category_slug TEXT NOT NULL,
  name_zh       TEXT,
  PRIMARY KEY (kind, domain_id, category_slug)
);

CREATE TABLE IF NOT EXISTS crawl_batches (   -- 每次「新目标走一遍流程」的批次溯源
  batch_id     TEXT PRIMARY KEY,
  topic        TEXT,
  domains_json TEXT,
  seed_file    TEXT,
  budget_usd   REAL,
  started_at   TEXT,
  note         TEXT
);

-- 线2 出口A：flash 抽取发现"新软件/实体"→生成的待搜索关键词队列（线3 search-expand 消费）。
CREATE TABLE IF NOT EXISTS search_keywords (
  keyword_norm  TEXT PRIMARY KEY,     -- 归一化去重键（已知关键词不重复搜）
  keyword       TEXT NOT NULL,        -- 原始关键词
  origin_entity TEXT,                 -- 触发它的实体 id（哪个新软件）
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | done | skipped
  reviewed      INTEGER NOT NULL DEFAULT 0, -- LLM 审核：0=待审 1=已审且保留（search-expand 只搜 reviewed=1）
  result_count  INTEGER NOT NULL DEFAULT 0,
  pages_fetched INTEGER NOT NULL DEFAULT 0, -- 实际成功获取的搜索结果页数
  created_at    TEXT NOT NULL,
  searched_at   TEXT,                  -- 实际调用搜索服务的时刻
  reviewed_at   TEXT,                  -- 关键词审核/离线过滤的决策时刻
  drop_reason   TEXT                   -- keyword_review | curate_* | search_failed
);
CREATE INDEX IF NOT EXISTS idx_search_keywords_status ON search_keywords(status);
CREATE INDEX IF NOT EXISTS idx_search_keywords_review ON search_keywords(status, reviewed);

-- 待打分候选 URL 队列：线3(搜索结果 kind=search) 与 线2出口B(related_urls kind=related) 都写这里，
-- 由 线4 score-candidates 统一打分后入 crawl_frontier。见 docs/四线闭环-发现引擎-方案.md。
CREATE TABLE IF NOT EXISTS url_candidates (
  url_hash    TEXT PRIMARY KEY,       -- normalizeUrl 后 urlHash（去重）
  url         TEXT NOT NULL,
  kind        TEXT NOT NULL,          -- search | related
  origin      TEXT,                   -- 来源关键词 / 来源页 url_hash
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | enqueued | rejected
  score       REAL,
  created_at  TEXT NOT NULL,
  scored_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_url_candidates_status ON url_candidates(status);

-- 每轮 focus-crawl 结束落一行运行指标，供跨轮对比/趋势/看板（见 src/crawl/metrics-store.ts、src/report.ts）。
CREATE TABLE IF NOT EXISTS crawl_runs (
  run_id            TEXT PRIMARY KEY,
  mode              TEXT NOT NULL,       -- focused | bfs
  task_name         TEXT,                -- 任务名（初始关键词摘要），取自 crawl_batches.topic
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

-- 统一「keep 页」语义：任一 provider 判 asset/discovery 即 keep（extract/dashboard 共用）。
CREATE VIEW IF NOT EXISTS v_keep_pages AS
SELECT url_hash, MAX(is_asset) AS is_asset, MAX(is_discovery) AS is_discovery
FROM page_labels GROUP BY url_hash
HAVING MAX(is_asset) = 1 OR MAX(is_discovery) = 1;

-- 站点级视图：aggregators 按页面存储（一个域名多行，如 receiverbook.de 72 行），
-- 「站点」概念此前只靠 domain 隐式聚合。sites 视图把同域名页面合并成一条站点级记录，
-- 供看板/图/下钻直接查询站点身份，避免各处重复写 GROUP BY domain 的 MAX/最长 拼装。
CREATE VIEW IF NOT EXISTS sites AS
SELECT
  domain,
  COUNT(*)                        AS page_count,
  MAX(COALESCE(listed_count, 0))  AS listed_count_max,
  SUM(COALESCE(listed_count, 0))  AS listed_count_sum,
  MIN(first_seen)                 AS first_seen,
  MAX(updated_at)                 AS updated_at,
  GROUP_CONCAT(DISTINCT agg_type) AS agg_types,
  MAX(domain_id)                  AS domain_id
FROM aggregators
WHERE domain IS NOT NULL AND domain <> ''
GROUP BY domain;

-- 索引/派生状态表：记录搜索索引是否 dirty（抽取更新后置 1），供服务端增量 reindex 判定。
CREATE TABLE IF NOT EXISTS index_state (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- 每次 pipeline 启动落一行，结束时回填 finished_at/status 与本轮产出报告快照（report_json）。
-- 「本轮」的数据范围由 [started_at, finished_at ?? now) 时间窗界定（见 src/dashboard/run-report.ts）。
CREATE TABLE IF NOT EXISTS pipeline_runs (
  started_at  TEXT NOT NULL,
  run_id      TEXT,               -- UUID；旧行迁移时按 started_at 回填
  finished_at TEXT,
  status      TEXT,               -- running | done | failed
  note        TEXT,               -- 启动参数摘要（种子/预算/模式）
  error       TEXT,               -- status=failed 时的错误摘要
  report_json TEXT                -- 跑完生成的产出报告 JSON 快照
);
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started ON pipeline_runs(started_at DESC);
CREATE TABLE IF NOT EXISTS runtime_locks (
  scope        TEXT PRIMARY KEY,
  owner_run_id TEXT NOT NULL,
  acquired_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  bucket TEXT NOT NULL,
  kind TEXT,
  tokens_in INTEGER NOT NULL,
  tokens_out INTEGER NOT NULL,
  cost_usd REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS github_repos (
  entity_id TEXT PRIMARY KEY,
  canonical TEXT,
  repo_url TEXT,
  owner TEXT,
  repo TEXT,
  purpose TEXT,
  protocols_json TEXT,
  has_network_port INTEGER,
  default_ports_json TEXT,
  language TEXT,
  summary_text TEXT,
  status TEXT,
  error TEXT,
  fetched_at TEXT,
  source TEXT,
  category TEXT,
  deployment_json TEXT,
  tech_stack_json TEXT,
  hardware_json TEXT,
  license TEXT,
  homepage TEXT,
  vendor TEXT,
  stars INTEGER,
  last_active TEXT,
  keywords_json TEXT,
  confidence REAL
);

CREATE TABLE IF NOT EXISTS protocol_summaries (
  entity_id TEXT PRIMARY KEY,
  canonical TEXT,
  purpose TEXT,
  category TEXT,
  bands_json TEXT,
  uses_json TEXT,
  related_software_json TEXT,
  summary_text TEXT,
  status TEXT,
  error TEXT,
  fetched_at TEXT
);

CREATE TABLE IF NOT EXISTS aggregator_summaries (
  url_hash TEXT PRIMARY KEY,
  url TEXT,
  domain TEXT,
  purpose TEXT,
  agg_type TEXT,
  lists_software_json TEXT,
  coverage_json TEXT,
  summary_text TEXT,
  status TEXT,
  error TEXT,
  fetched_at TEXT
);

CREATE TABLE IF NOT EXISTS entity_domain_summaries (
  entity_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  canonical TEXT,
  kind TEXT,
  purpose TEXT,
  summary_text TEXT,
  sources_json TEXT,
  model TEXT,
  status TEXT,
  error TEXT,
  fetched_at TEXT,
  PRIMARY KEY (entity_id, domain_id)
);

CREATE TABLE IF NOT EXISTS search_vec (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT,
  ref TEXT,
  title TEXT,
  url TEXT,
  body TEXT,
  vec BLOB,
  dim INTEGER
);

-- PUBLICATION_SCHEMA_BEGIN
CREATE TABLE IF NOT EXISTS publication_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT OR IGNORE INTO publication_settings (key, value) VALUES ('outbox_enabled', '1');

CREATE TABLE IF NOT EXISTS publish_outbox (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT,
  event_type     TEXT NOT NULL CHECK(event_type IN ('page_bundle','entity_bundle','reference_data','run_snapshot')),
  aggregate_key  TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_publish_outbox_seq ON publish_outbox(seq);
CREATE INDEX IF NOT EXISTS idx_publish_outbox_aggregate ON publish_outbox(event_type, aggregate_key, seq);

CREATE TABLE IF NOT EXISTS publish_sources (
  source_id         TEXT PRIMARY KEY,
  display_name      TEXT NOT NULL,
  path_fingerprint  TEXT NOT NULL UNIQUE,
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at        TEXT NOT NULL,
  last_seen_at      TEXT,
  last_source_seq   INTEGER NOT NULL DEFAULT 0,
  last_source_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS publish_watermarks (
  source_id          TEXT PRIMARY KEY,
  last_seq           INTEGER NOT NULL DEFAULT 0,
  last_published_at  TEXT,
  last_batch_id      TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL,
  FOREIGN KEY(source_id) REFERENCES publish_sources(source_id)
);

CREATE TABLE IF NOT EXISTS publish_batches (
  batch_id        TEXT PRIMARY KEY,
  source_id       TEXT NOT NULL,
  seq_from        INTEGER NOT NULL,
  seq_to          INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK(status IN ('running','done','failed','index_pending')),
  events_read     INTEGER NOT NULL DEFAULT 0,
  events_compacted INTEGER NOT NULL DEFAULT 0,
  inserted        INTEGER NOT NULL DEFAULT 0,
  updated         INTEGER NOT NULL DEFAULT 0,
  unchanged       INTEGER NOT NULL DEFAULT 0,
  skipped         INTEGER NOT NULL DEFAULT 0,
  conflicts       INTEGER NOT NULL DEFAULT 0,
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  error_class     TEXT,
  error_summary   TEXT,
  duration_ms     INTEGER,
  FOREIGN KEY(source_id) REFERENCES publish_sources(source_id)
);
CREATE INDEX IF NOT EXISTS idx_publish_batches_source_started
  ON publish_batches(source_id, started_at DESC);

CREATE TABLE IF NOT EXISTS published_run_snapshots (
  source_id       TEXT NOT NULL,
  run_id          TEXT NOT NULL,
  captured_at     TEXT NOT NULL,
  status          TEXT,
  queued          INTEGER NOT NULL DEFAULT 0,
  fetching        INTEGER NOT NULL DEFAULT 0,
  done            INTEGER NOT NULL DEFAULT 0,
  skipped         INTEGER NOT NULL DEFAULT 0,
  blocked         INTEGER NOT NULL DEFAULT 0,
  failed          INTEGER NOT NULL DEFAULT 0,
  processed       INTEGER NOT NULL DEFAULT 0,
  inflight        INTEGER NOT NULL DEFAULT 0,
  llm_usd         REAL NOT NULL DEFAULT 0,
  serper_calls    INTEGER NOT NULL DEFAULT 0,
  last_event_at   TEXT,
  report_json     TEXT,
  batch_id        TEXT NOT NULL,
  PRIMARY KEY(source_id, run_id, captured_at),
  FOREIGN KEY(source_id) REFERENCES publish_sources(source_id),
  FOREIGN KEY(batch_id) REFERENCES publish_batches(batch_id)
);
CREATE INDEX IF NOT EXISTS idx_published_run_snapshots_latest
  ON published_run_snapshots(source_id, run_id, captured_at DESC);

CREATE TABLE IF NOT EXISTS publish_record_map (
  source_id          TEXT NOT NULL,
  table_name         TEXT NOT NULL,
  source_key         TEXT NOT NULL,
  target_key         TEXT NOT NULL,
  source_updated_at  TEXT,
  content_hash       TEXT NOT NULL,
  last_batch_id      TEXT NOT NULL,
  published_at       TEXT NOT NULL,
  PRIMARY KEY(source_id, table_name, source_key),
  FOREIGN KEY(source_id) REFERENCES publish_sources(source_id),
  FOREIGN KEY(last_batch_id) REFERENCES publish_batches(batch_id)
);
CREATE INDEX IF NOT EXISTS idx_publish_record_map_target
  ON publish_record_map(table_name, target_key);

CREATE TABLE IF NOT EXISTS publish_entity_map (
  source_id         TEXT NOT NULL,
  source_entity_id  TEXT NOT NULL,
  target_entity_id  TEXT NOT NULL,
  natural_key       TEXT NOT NULL,
  mapped_at         TEXT NOT NULL,
  last_batch_id     TEXT NOT NULL,
  PRIMARY KEY(source_id, source_entity_id),
  FOREIGN KEY(source_id) REFERENCES publish_sources(source_id),
  FOREIGN KEY(last_batch_id) REFERENCES publish_batches(batch_id)
);
CREATE INDEX IF NOT EXISTS idx_publish_entity_map_target
  ON publish_entity_map(target_entity_id);

CREATE TABLE IF NOT EXISTS published_record_history (
  history_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name       TEXT NOT NULL,
  target_key       TEXT NOT NULL,
  old_content_hash TEXT,
  new_content_hash TEXT NOT NULL,
  old_source_id    TEXT,
  new_source_id    TEXT NOT NULL,
  old_business_at  TEXT,
  new_business_at  TEXT,
  value_summary    TEXT,
  batch_id         TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  FOREIGN KEY(batch_id) REFERENCES publish_batches(batch_id)
);
CREATE INDEX IF NOT EXISTS idx_published_record_history_target
  ON published_record_history(table_name, target_key, created_at DESC);

CREATE TABLE IF NOT EXISTS publish_conflicts (
  conflict_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id       TEXT NOT NULL,
  table_name      TEXT NOT NULL,
  source_key      TEXT NOT NULL,
  target_key      TEXT,
  conflict_type   TEXT NOT NULL,
  field_summary   TEXT,
  batch_id        TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  FOREIGN KEY(source_id) REFERENCES publish_sources(source_id),
  FOREIGN KEY(batch_id) REFERENCES publish_batches(batch_id)
);
CREATE INDEX IF NOT EXISTS idx_publish_conflicts_source_created
  ON publish_conflicts(source_id, created_at DESC);
-- PUBLICATION_SCHEMA_END

-- PUBLICATION_OUTBOX_TRIGGERS_BEGIN
CREATE TRIGGER IF NOT EXISTS trg_publish_pages_insert AFTER INSERT ON pages
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_pages_update
AFTER UPDATE OF title,text,status,skip_reason,http_status,content_type,final_url,fetched_at,content_hash ON pages
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_page_labels_insert AFTER INSERT ON page_labels
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_page_labels_update AFTER UPDATE ON page_labels
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_page_extractions_insert AFTER INSERT ON page_extractions
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_page_extractions_update AFTER UPDATE ON page_extractions
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_page_entities_insert AFTER INSERT ON page_entities
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_page_entities_update AFTER UPDATE ON page_entities
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_aggregators_insert AFTER INSERT ON aggregators
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_aggregators_update AFTER UPDATE ON aggregators
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_aggregator_summaries_insert AFTER INSERT ON aggregator_summaries
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_aggregator_summaries_update AFTER UPDATE ON aggregator_summaries
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'page_bundle', NEW.url_hash, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_entities_insert AFTER INSERT ON entities
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_entities_update AFTER UPDATE ON entities
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_entity_aliases_insert AFTER INSERT ON entity_aliases
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_entity_aliases_update AFTER UPDATE ON entity_aliases
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_asset_instances_insert AFTER INSERT ON asset_instances
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  SELECT (SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
         'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE NEW.entity_id IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_asset_instances_update AFTER UPDATE ON asset_instances
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  SELECT (SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
         'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE NEW.entity_id IS NOT NULL;
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_entity_domains_insert AFTER INSERT ON entity_domains
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_entity_domains_update AFTER UPDATE ON entity_domains
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_github_repos_insert AFTER INSERT ON github_repos
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_github_repos_update AFTER UPDATE ON github_repos
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_protocol_summaries_insert AFTER INSERT ON protocol_summaries
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_protocol_summaries_update AFTER UPDATE ON protocol_summaries
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_entity_domain_summaries_insert AFTER INSERT ON entity_domain_summaries
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_entity_domain_summaries_update AFTER UPDATE ON entity_domain_summaries
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'entity_bundle', NEW.entity_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_domains_insert AFTER INSERT ON domains
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'reference_data', NEW.domain_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_domains_update AFTER UPDATE ON domains
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'reference_data', NEW.domain_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_categories_insert AFTER INSERT ON categories
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'reference_data', NEW.kind || ':' || COALESCE(NEW.domain_id,''), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_categories_update AFTER UPDATE ON categories
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'reference_data', NEW.kind || ':' || COALESCE(NEW.domain_id,''), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_domain_labels_insert AFTER INSERT ON domain_labels
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'reference_data', NEW.domain, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_domain_labels_update AFTER UPDATE ON domain_labels
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0'
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES ((SELECT run_id FROM pipeline_runs WHERE status='running' AND run_id IS NOT NULL ORDER BY started_at DESC LIMIT 1),
          'reference_data', NEW.domain, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER IF NOT EXISTS trg_publish_pipeline_runs_insert AFTER INSERT ON pipeline_runs
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0' AND NEW.run_id IS NOT NULL
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES (NEW.run_id, 'run_snapshot', NEW.run_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER IF NOT EXISTS trg_publish_pipeline_runs_update AFTER UPDATE ON pipeline_runs
WHEN (SELECT value FROM publication_settings WHERE key='outbox_enabled') <> '0' AND NEW.run_id IS NOT NULL
BEGIN
  INSERT INTO publish_outbox(run_id,event_type,aggregate_key,created_at)
  VALUES (NEW.run_id, 'run_snapshot', NEW.run_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
-- PUBLICATION_OUTBOX_TRIGGERS_END
