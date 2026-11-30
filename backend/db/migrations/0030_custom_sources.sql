CREATE TABLE custom_source (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  manifest_url TEXT NOT NULL UNIQUE,
  kinds_json TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
);
