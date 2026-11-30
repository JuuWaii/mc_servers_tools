-- Atomic observation anchor for managed whole-tree forward publication. Legacy
-- switched rows intentionally have no record; they are not backfilled.
CREATE TABLE instance_migration_forward_evidence (
  migration_id TEXT PRIMARY KEY NOT NULL REFERENCES instance_migration (id) ON DELETE RESTRICT,
  payload_json TEXT NOT NULL CHECK (length(payload_json) BETWEEN 1 AND 4096),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*')
);
