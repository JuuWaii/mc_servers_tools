-- Facts only. The original config bytes, when present, are staged mode 0600
-- next to server.properties and removed after commit or rollback.
CREATE TABLE instance_port_change (
  instance_id TEXT PRIMARY KEY REFERENCES instance(id),
  nonce TEXT NOT NULL,
  previous_port INTEGER,
  target_port INTEGER NOT NULL CHECK(target_port BETWEEN 1 AND 65535),
  previous_etag TEXT,
  target_etag TEXT NOT NULL,
  root_dev INTEGER NOT NULL,
  root_ino INTEGER NOT NULL
);
