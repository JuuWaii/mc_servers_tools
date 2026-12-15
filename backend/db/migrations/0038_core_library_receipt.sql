-- No backfill. An older index describes a file but is not evidence that an
-- official resolution, cache verification and library operation all succeeded.
CREATE TABLE core_library_receipt (
  cache_key TEXT PRIMARY KEY NOT NULL,
  operation_id TEXT NOT NULL REFERENCES operation(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('mojang','paper','folia')),
  game_version TEXT NOT NULL,
  build TEXT NOT NULL,
  file_name TEXT NOT NULL,
  artifact_url TEXT NOT NULL,
  official_digest TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  sha256 TEXT NOT NULL,
  java_major INTEGER,
  downloaded_at_ms INTEGER NOT NULL,
  verified_at_ms INTEGER NOT NULL,
  index_revision TEXT NOT NULL,
  blob_revision TEXT NOT NULL
);
CREATE INDEX idx_core_library_receipt_sha256 ON core_library_receipt(sha256);
