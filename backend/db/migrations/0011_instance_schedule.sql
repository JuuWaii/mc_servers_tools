-- R4: single scheduling engine (kind=save|snapshot); storage_schedules is unused.
CREATE TABLE instance_schedule (
  id              TEXT PRIMARY KEY,
  instance_id     TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  kind            TEXT NOT NULL CHECK (kind IN ('save','snapshot')),
  rrule           TEXT NOT NULL,
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  next_run_at_ms  INTEGER,
  last_run_at_ms  INTEGER,
  last_result_json TEXT,
  snapshot_options_json TEXT,
  created_at_ms   INTEGER NOT NULL,
  updated_at_ms   INTEGER NOT NULL
);
CREATE INDEX idx_instance_schedule_due ON instance_schedule (enabled, next_run_at_ms);
CREATE INDEX idx_instance_schedule_instance ON instance_schedule (instance_id, created_at_ms);
