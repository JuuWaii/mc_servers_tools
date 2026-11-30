// Round69 test-only child. No args: fixed mode from env, test-owned roots only.
// FS mode performs guarded RENAME_EXCL old->oldgen/new->root + journal phases,
// then signals READY and waits to be SIGKILLed by the parent.
// DB mode performs a real temp SQLite receipt commit, signals READY, waits.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { MigrationReceiptTransaction } from '../../backend/runtime/migration-receipt-transaction.js';
import { persistGenerationIntent, appendGenerationPhase } from '../../backend/runtime/new-instance-generation-journal.js';

const mode = process.env.R69_MODE;
function fail(msg) { process.stderr.write(`R69_CHILD_FAIL ${msg}\n`); process.exit(2); }
function ready(obj) { process.stdout.write(`R69_READY ${JSON.stringify({ pid: process.pid, ...obj })}\n`); }
function hold() { setInterval(() => {}, 1000); }

if (mode === 'fs') {
  const gen = process.env.R69_GEN; const bin = process.env.R69_C_BIN; const journal = process.env.R69_JOURNAL;
  const ids = { instanceId: process.env.R69_INSTANCE_ID, nonce: process.env.R69_NONCE, oldGenerationId: process.env.R69_OLD_GEN, newGenerationId: process.env.R69_NEW_GEN, oldReceiptId: process.env.R69_OLD_RECEIPT, newReceiptId: process.env.R69_NEW_RECEIPT };
  if (!gen || !bin || !journal) fail('missing fs env');
  const intent = { schemaVersion: 1, ...ids, phase: 'prepared' };
  const persisted = await persistGenerationIntent({ journalParent: journal, intent });
  const run = (modeName) => {
    const fd = fs.openSync(gen, 'r');
    try {
      const r = spawnSync(bin, [modeName], { stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8' });
      if (r.status !== 0) fail(`${modeName}: ${r.stderr}`);
      return JSON.parse(r.stdout.trim());
    } finally { fs.closeSync(fd); }
  };
  run('old-to-oldgen');
  await appendGenerationPhase({ journalParent: journal, instanceId: ids.instanceId, nonce: ids.nonce, phase: 'old_moved', authority: persisted.authority });
  run('new-to-root');
  await appendGenerationPhase({ journalParent: journal, instanceId: ids.instanceId, nonce: ids.nonce, phase: 'new_installed', authority: persisted.authority });
  ready({ mode: 'fs', stage: 'new_installed' });
  hold();
} else if (mode === 'db') {
  const dbPath = process.env.R69_DB; const scope = process.env.R69_DB_SCOPE;
  const instanceId = process.env.R69_INSTANCE_ID; const migrationId = process.env.R69_MIGRATION_ID; const nonce = process.env.R69_NONCE;
  if (!dbPath || !instanceId || !migrationId || !nonce || !scope) fail('missing db env');
  // Scope check BEFORE openDatabase: real DB must be exactly under the owned temp scope.
  let realDb = null; let realScope = null;
  try { realScope = fs.realpathSync(scope); realDb = fs.realpathSync(dbPath); } catch { fail('db scope path unavailable'); }
  if (!realScope.startsWith('/private/tmp/mc001-r67-r69-') || !(realDb === realScope || realDb.startsWith(`${realScope}${path.sep}`))) fail('db outside owned scope');

  // Committed branch first performs actual FS move + journal phases, then DB commit.
  const gen = process.env.R69_GEN; const bin = process.env.R69_C_BIN; const journal = process.env.R69_JOURNAL;
  if (!gen || !bin || !journal) fail('missing fs env for committed branch');
  const journalIds = { instanceId: process.env.R69_JOURNAL_INSTANCE_ID, nonce: process.env.R69_JOURNAL_NONCE, oldGenerationId: process.env.R69_OLD_GEN, newGenerationId: process.env.R69_NEW_GEN, oldReceiptId: process.env.R69_JOURNAL_OLD_RECEIPT, newReceiptId: process.env.R69_JOURNAL_NEW_RECEIPT };
  const intent = { schemaVersion: 1, ...journalIds, phase: 'prepared' };
  const persisted = await persistGenerationIntent({ journalParent: journal, intent });
  const run = (modeName) => {
    const fd = fs.openSync(gen, 'r');
    try {
      const r = spawnSync(bin, [modeName], { stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8' });
      if (r.status !== 0) fail(`${modeName}: ${r.stderr}`);
      return JSON.parse(r.stdout.trim());
    } finally { fs.closeSync(fd); }
  };
  run('old-to-oldgen');
  await appendGenerationPhase({ journalParent: journal, instanceId: journalIds.instanceId, nonce: journalIds.nonce, phase: 'old_moved', authority: persisted.authority });
  run('new-to-root');
  await appendGenerationPhase({ journalParent: journal, instanceId: journalIds.instanceId, nonce: journalIds.nonce, phase: 'new_installed', authority: persisted.authority });

  const db = openDatabase(realDb, new URL('../../backend/db/migrations/', import.meta.url).pathname);
  const locks = new InstanceLocks({ db, bootId: `r69-child-${process.pid}` });
  const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r69-db-commit' });
  db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(nonce, migrationId);
  const tx = new MigrationReceiptTransaction({ db, locks });
  const result = tx.commit({ instanceId, migrationId, lockToken: lock.ownerToken });
  ready({ mode: 'db', stage: 'db_committed', receiptId: result.receiptId, fs: 'new_installed', journal: 'new_installed' });
  hold();
} else {
  fail('unknown mode');
}
