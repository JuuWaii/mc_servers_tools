-- QA R-2: record both the JVM architecture (os.arch) and the launcher binary
-- architecture, plus warnings (e.g. Rosetta) for R10 display.
ALTER TABLE runtime_java ADD COLUMN binary_arch TEXT;
ALTER TABLE runtime_java ADD COLUMN rosetta INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runtime_java ADD COLUMN warnings_json TEXT;
