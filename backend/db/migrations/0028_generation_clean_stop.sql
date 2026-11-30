-- Last controller-observed graceful shutdown for a migrated generation.
-- run_id is compared to the current launch row, which changes on each start.
CREATE TABLE instance_generation_clean_stop (
  instance_id TEXT PRIMARY KEY REFERENCES instance(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  start_token TEXT NOT NULL,
  root_json TEXT NOT NULL,
  cutoff_ms REAL NOT NULL,
  recorded_at_ms INTEGER NOT NULL
);
