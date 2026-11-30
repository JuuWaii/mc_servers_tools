-- R112 immutable first-launch config completion evidence. One row per
-- migration; UPDATE/DELETE are rejected by triggers. No file/startup access.
CREATE TABLE instance_migration_first_launch_config_evidence (
  evidence_id TEXT PRIMARY KEY NOT NULL,
  migration_id TEXT NOT NULL UNIQUE REFERENCES instance_migration (id) ON DELETE RESTRICT,
  instance_id TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  nonce TEXT NOT NULL,
  original_operation_id TEXT NOT NULL,
  forward_evidence_sha256 TEXT NOT NULL CHECK (length(forward_evidence_sha256) = 64 AND forward_evidence_sha256 NOT GLOB '*[^0-9a-f]*'),
  phase_tail_sha256 TEXT NOT NULL CHECK (length(phase_tail_sha256) = 64 AND phase_tail_sha256 NOT GLOB '*[^0-9a-f]*'),
  source_config_sha256 TEXT NOT NULL CHECK (length(source_config_sha256) = 64 AND source_config_sha256 NOT GLOB '*[^0-9a-f]*'),
  source_config_size INTEGER NOT NULL CHECK (source_config_size > 0),
  trial_config_sha256 TEXT NOT NULL CHECK (length(trial_config_sha256) = 64 AND trial_config_sha256 NOT GLOB '*[^0-9a-f]*'),
  trial_config_size INTEGER NOT NULL CHECK (trial_config_size > 0),
  target_config_sha256 TEXT NOT NULL CHECK (length(target_config_sha256) = 64 AND target_config_sha256 NOT GLOB '*[^0-9a-f]*'),
  target_config_size INTEGER NOT NULL CHECK (target_config_size > 0),
  non_config_digest TEXT NOT NULL CHECK (length(non_config_digest) = 64 AND non_config_digest NOT GLOB '*[^0-9a-f]*'),
  payload_json TEXT NOT NULL CHECK (length(payload_json) BETWEEN 1 AND 8192),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms > 0)
);
CREATE INDEX idx_first_launch_config_evidence_instance ON instance_migration_first_launch_config_evidence (instance_id, created_at_ms);

CREATE TRIGGER trg_first_launch_config_evidence_no_update
BEFORE UPDATE ON instance_migration_first_launch_config_evidence
BEGIN
  SELECT RAISE(ABORT, 'first-launch config evidence is immutable');
END;

CREATE TRIGGER trg_first_launch_config_evidence_no_delete
BEFORE DELETE ON instance_migration_first_launch_config_evidence
BEGIN
  SELECT RAISE(ABORT, 'first-launch config evidence is immutable');
END;
