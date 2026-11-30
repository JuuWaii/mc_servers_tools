-- Authoritative per-instance core install receipt. Only the trusted core
-- installer/migration path may write this; .mc-core.json is a display cache.
CREATE TABLE instance_core_receipt (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  receipt_version INTEGER NOT NULL,
  provider TEXT NOT NULL,
  instance_core TEXT NOT NULL,
  game_version TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  artifact_sha1 TEXT,
  artifact_size INTEGER NOT NULL,
  artifact_path_relative TEXT NOT NULL,
  artifact_source_url TEXT NOT NULL,
  installer_version TEXT NOT NULL,
  install_operation_id TEXT,
  launch_flags_json TEXT,
  status TEXT NOT NULL,
  migration_id TEXT,
  created_at_ms INTEGER NOT NULL,
  superseded_at_ms INTEGER
);
CREATE INDEX idx_core_receipt_instance_status ON instance_core_receipt (instance_id, status);
CREATE UNIQUE INDEX uq_core_receipt_active ON instance_core_receipt (instance_id) WHERE status = 'active';
