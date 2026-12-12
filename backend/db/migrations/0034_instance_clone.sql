-- A request survives a lost HTTP response. Only unfinished entries own a staging tree.
CREATE TABLE instance_clone (
  operation_id TEXT PRIMARY KEY REFERENCES operation(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES instance(id),
  request_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  target_id TEXT NOT NULL UNIQUE,
  stage_dev TEXT,
  stage_ino TEXT,
  pending INTEGER NOT NULL DEFAULT 1 CHECK (pending IN (0,1)),
  UNIQUE(source_id, request_id)
);
CREATE UNIQUE INDEX idx_clone_pending ON instance_clone(source_id) WHERE pending=1;
