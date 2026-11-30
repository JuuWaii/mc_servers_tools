-- Record ownership before moving a managed runtime outside its active path.
CREATE TABLE java_runtime_gc (
  runtime_id TEXT PRIMARY KEY REFERENCES runtime_java(id) ON DELETE RESTRICT,
  previous_state TEXT NOT NULL CHECK (previous_state IN ('active', 'deprecated')),
  directory_identity TEXT NOT NULL,
  launcher_identity TEXT NOT NULL,
  quarantined_at_ms INTEGER
);
