CREATE TABLE pipeline_runs (
  run_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  started_at TEXT,
  finished_at TEXT,
  heartbeat_at TEXT,
  config_snapshot_json TEXT NOT NULL CHECK (json_valid(config_snapshot_json)),
  budget_micros INTEGER,
  stop_reason TEXT,
  error_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE work_items (
  work_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(run_id) ON DELETE CASCADE,
  task_kind TEXT NOT NULL,
  payload_version INTEGER NOT NULL CHECK (payload_version >= 1),
  subject_key TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'processing', 'retry_wait', 'succeeded', 'failed', 'cancelled')
  ),
  priority INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TEXT,
  result_ref TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (run_id, task_kind, subject_key)
);

CREATE INDEX work_items_claim_idx
  ON work_items(status, next_attempt_at, priority DESC, created_at, work_id);
CREATE INDEX work_items_run_status_idx ON work_items(run_id, status);

CREATE TABLE work_attempts (
  attempt_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES work_items(work_id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT CHECK (outcome IN ('succeeded', 'retry', 'failed', 'cancelled', 'lease_expired')),
  error_code TEXT,
  error_message TEXT,
  retryable INTEGER CHECK (retryable IN (0, 1)),
  metrics_json TEXT CHECK (metrics_json IS NULL OR json_valid(metrics_json))
);

CREATE INDEX work_attempts_work_idx ON work_attempts(work_id, started_at, attempt_id);

CREATE TABLE work_events (
  event_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES work_items(work_id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES work_attempts(attempt_id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  event_at TEXT NOT NULL,
  data_json TEXT NOT NULL CHECK (json_valid(data_json))
);

CREATE INDEX work_events_work_idx ON work_events(work_id, event_at, event_id);

CREATE TABLE task_results (
  result_ref TEXT PRIMARY KEY,
  work_id TEXT NOT NULL UNIQUE REFERENCES work_items(work_id) ON DELETE CASCADE,
  result_kind TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  created_at TEXT NOT NULL
);

CREATE TABLE usage_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(run_id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_request_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_units INTEGER NOT NULL DEFAULT 0 CHECK (input_units >= 0),
  output_units INTEGER NOT NULL DEFAULT 0 CHECK (output_units >= 0),
  amount_micros INTEGER NOT NULL CHECK (amount_micros >= 0),
  occurred_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  UNIQUE (provider, provider_request_id)
);

CREATE INDEX usage_events_run_idx ON usage_events(run_id, occurred_at, event_id);

CREATE TABLE resources (
  resource_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('url', 'file', 'repository', 'api-endpoint')),
  canonical_key TEXT NOT NULL,
  locator_json TEXT NOT NULL CHECK (json_valid(locator_json)),
  discovered_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (kind, canonical_key)
);

CREATE TABLE resource_sources (
  resource_id TEXT NOT NULL REFERENCES resources(resource_id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  source_key TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (resource_id, source_kind, source_key)
);

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resources(resource_id) ON DELETE RESTRICT,
  content_hash TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  storage_key TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL
);

CREATE INDEX artifacts_resource_idx ON artifacts(resource_id, collected_at, artifact_id);

CREATE TABLE documents (
  document_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  parser_name TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  title TEXT,
  text_storage_ref TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  text_byte_length INTEGER NOT NULL CHECK (text_byte_length >= 0),
  links_json TEXT NOT NULL CHECK (json_valid(links_json)),
  media_type TEXT NOT NULL,
  language TEXT,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL,
  UNIQUE (artifact_id, parser_name, parser_version)
);

CREATE INDEX documents_artifact_idx ON documents(artifact_id, created_at, document_id);

CREATE TABLE document_labels (
  document_id TEXT NOT NULL REFERENCES documents(document_id) ON DELETE CASCADE,
  classifier_name TEXT NOT NULL,
  classifier_version TEXT NOT NULL,
  label_kind TEXT NOT NULL,
  label_value TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (document_id, classifier_name, classifier_version, label_kind)
);

CREATE TABLE entities (
  entity_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  description TEXT,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (kind, canonical_name)
);

CREATE TABLE entity_aliases (
  entity_id TEXT NOT NULL REFERENCES entities(entity_id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  PRIMARY KEY (entity_id, alias)
);

CREATE TABLE entity_instances (
  instance_id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(entity_id) ON DELETE CASCADE,
  document_id TEXT REFERENCES documents(document_id) ON DELETE SET NULL,
  instance_kind TEXT NOT NULL,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE relation_assertions (
  producer_key TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object_key TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  asserted_at TEXT NOT NULL,
  PRIMARY KEY (producer_key, subject_key, predicate, object_key)
);

CREATE INDEX relation_assertions_projection_idx
  ON relation_assertions(subject_key, predicate, object_key, producer_key);

CREATE TABLE relation_projection (
  subject_key TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object_key TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  source_count INTEGER NOT NULL CHECK (source_count >= 1),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (subject_key, predicate, object_key)
);
