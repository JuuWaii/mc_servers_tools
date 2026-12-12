-- Private restore evidence. The restore job remains the public history record.
CREATE TABLE storage_restore_recovery (
  job_id TEXT PRIMARY KEY REFERENCES storage_restore_jobs(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL UNIQUE,
  swap_json TEXT
);
CREATE INDEX idx_storage_restore_jobs_active
  ON storage_restore_jobs(instance_id, mode, state);
