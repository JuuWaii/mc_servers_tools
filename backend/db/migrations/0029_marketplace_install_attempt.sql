CREATE TABLE marketplace_install_attempt (
  key_sha256 TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  instance_id TEXT,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operation(id)
) STRICT;

CREATE INDEX marketplace_install_attempt_request ON marketplace_install_attempt (session_id, request_sha256);
