-- Terminal proof that the source generation never entered native publication.
CREATE TABLE instance_managed_candidate_abandon (
  migration_id TEXT PRIMARY KEY REFERENCES instance_migration(id) ON DELETE RESTRICT,
  instance_id TEXT NOT NULL REFERENCES instance(id) ON DELETE RESTRICT,
  old_receipt_id TEXT NOT NULL REFERENCES instance_core_receipt(id) ON DELETE RESTRICT,
  source_tree_sha256 TEXT NOT NULL CHECK(length(source_tree_sha256)=64 AND source_tree_sha256 NOT GLOB '*[^0-9a-f]*'),
  reverted_at_ms INTEGER NOT NULL
);
