-- Name-only optimistic version survives process changes and A -> B -> A.
ALTER TABLE instance ADD COLUMN name_revision INTEGER NOT NULL DEFAULT 0;
