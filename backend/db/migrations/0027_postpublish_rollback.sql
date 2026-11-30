CREATE TABLE instance_generation_postpublish_rollback (
  migration_id TEXT PRIMARY KEY REFERENCES instance_migration(id) ON DELETE RESTRICT,
  instance_id TEXT NOT NULL UNIQUE REFERENCES instance(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('moving','complete')),
  proof_json TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  CHECK((state='moving' AND completed_at_ms IS NULL) OR (state='complete' AND completed_at_ms IS NOT NULL))
);
