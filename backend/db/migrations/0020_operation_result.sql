-- Round84: durable terminal result projection for operations. Only sanitized
-- import.commit success projection {instanceId} is persisted; never paths or
-- arbitrary run result. Additive; old databases keep NULL.
ALTER TABLE operation ADD COLUMN result_json TEXT;
