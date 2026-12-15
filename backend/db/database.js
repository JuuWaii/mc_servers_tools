// SQLite access layer. Single writer inside the daemon; WAL mode; all SQL for
// metadata lives here (repositories), never in HTTP handlers.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const PRAGMAS = [
  'PRAGMA journal_mode=WAL',
  'PRAGMA synchronous=NORMAL',
  'PRAGMA busy_timeout=5000',
  'PRAGMA foreign_keys=ON',
];

/**
 * @param {string} dbFile
 * @param {string} migrationsDir
 */
export function openDatabase(dbFile, migrationsDir) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbFile);
  for (const pragma of PRAGMAS) db.exec(pragma);
  applyMigrations(db, migrationsDir);
  return db;
}

export function applyMigrations(db, migrationsDir) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at_ms INTEGER NOT NULL
  )`);
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort();
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  let record;
  for (const file of files) {
    const version = Number.parseInt(file, 10);
    if (!Number.isInteger(version)) throw new Error(`bad migration filename: ${file}`);
    if (applied.has(version)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      record ??= db.prepare('INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?, ?)');
      record.run(version, Date.now());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${file} failed: ${error.message}`, { cause: error });
    }
  }
}
