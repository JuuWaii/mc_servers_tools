-- Migration journal for task47 first slice. Read-only classifier today; producer
-- (atomic receipt/DB commit) is a later task. No active receipt is created here.
CREATE TABLE instance_migration_txn (
  migration_id TEXT PRIMARY KEY,
  phase TEXT NOT NULL CHECK (phase IN (
    'candidate_ready','trial_attested','switch_intent','backup_ready','promoted',
    'receipt_committed','rolled_back','failed','recovery_required'
  )),
  provider TEXT,
  target_core TEXT,
  target_version TEXT,
  artifact_sha256 TEXT,
  artifact_size INTEGER,
  artifact_source_url TEXT,
  candidate_jar_sha256 TEXT,
  trial_attestation_id TEXT,
  java_runtime_id TEXT,
  java_snapshot_json TEXT,
  old_receipt_id TEXT,
  new_receipt_id TEXT,
  backup_dir TEXT,
  backup_manifest_json TEXT,
  operation_id TEXT,
  commit_nonce TEXT,
  failure_reason TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_migration_txn_phase ON instance_migration_txn (phase);

CREATE TABLE instance_migration_trial_attestation (
  id TEXT PRIMARY KEY,
  migration_id TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  candidate_jar_sha256 TEXT NOT NULL,
  runtime_id TEXT,
  runtime_snapshot_json TEXT,
  port INTEGER,
  loopback INTEGER,
  ready_kind TEXT,
  evidence_sha256 TEXT,
  attested_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_migration_attestation_migration ON instance_migration_trial_attestation (migration_id);
