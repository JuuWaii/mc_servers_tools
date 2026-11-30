-- A private R114 marker alone cannot create a restartable runtime history.
CREATE TABLE instance_generation_launch (
  migration_id TEXT PRIMARY KEY REFERENCES instance_migration(id),
  instance_id TEXT NOT NULL REFERENCES instance(id),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES instance_start_attempt(id),
  run_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('reserved','spawning','running','retryable','restartable','uncertain')),
  owner_pid INTEGER NOT NULL,
  pid INTEGER,
  start_token TEXT,
  stable INTEGER NOT NULL DEFAULT 0 CHECK(stable IN (0,1)),
  ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1))
);

CREATE INDEX idx_generation_launch_instance_state ON instance_generation_launch (instance_id, state);
