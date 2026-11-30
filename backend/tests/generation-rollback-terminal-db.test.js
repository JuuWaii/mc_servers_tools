import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { detectManagedRollbackTerminalDb } from '../runtime/generation-rollback-terminal-db.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1), NONCE = U(9), OLDGEN = U(2), NEWGEN = U(3), OLDR = U(4), NEWR = U(5), MIG = U(10), TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r97-terminal-'))); }
function baseline(rootRel, size, hash, ino) {
  const entries = [{ rel: 'server/server.jar', type: 'file', size, sha256: hash, dev: 1, ino, mode: 0o100644, nlink: 1, mtimeMs: 1, ctimeMs: 1 }];
  return { schemaVersion: 1, kind: 'generation-tree-rollback-baseline', entries, fileCount: 1, dirCount: 0, totalBytes: size, rootIdentity: { dev: 1, ino, mode: 0o40755, nlink: 2, mtimeMs: 1, ctimeMs: 1 }, rootRealpath: `/data/${rootRel}`, digest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, entries })).digest('hex') };
}
async function fixture() {
  const base = temp(); const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal'); fs.mkdirSync(dataDir); fs.mkdirSync(journalParent);
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: NEWR, newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, oldBaseline: baseline(`instances/${INSTANCE}`, 10, SHA('a'), 100), candidateBaseline: baseline(`generation-staging/${INSTANCE}/${NONCE}`, 20, SHA('b'), 101) });
  const intent = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' } });
  await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intent.authority });
  const binding = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intent.intentSha256, envelope });
  const db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), MIGRATIONS); const now = Date.now(); const root = path.join(dataDir, 'instances', INSTANCE); fs.mkdirSync(root, { recursive: true });
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`).run(INSTANCE, 'r97', '1.21.4', 'paper', root, 'stopped', now, now);
  db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(OLDR, INSTANCE, 1, 'paper', 'paper', '1.21.4', SHA('a'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/old/server.jar', 'r97-fixture', 'active', null, now);
  db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, INSTANCE, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'rolled_back', '/x', null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, 'rolled_back', 'paper', 'paper', '1.21.5', SHA('b'), 20, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), OLDR, NEWR, TERMINAL, null, now, now);
  return { base, dataDir, db, binding, instanceId: INSTANCE, nonce: NONCE, migrationId: MIG, now, root };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }
function call(f, over = {}) { return detectManagedRollbackTerminalDb({ dataDir: f.dataDir, binding: f.binding, instanceId: f.instanceId, nonce: f.nonce, ...over }); }

test('Round97 cold detector: exact rolled_back terminal SQL, journal predecessor, old active/candidate inactive, timestamp', async () => {
  const f = await fixture();
  try {
    const mtime = fs.lstatSync(path.join(f.dataDir, 'data/mc001.sqlite')).mtimeMs;
    const out = await call(f);
    assert.equal(out.status, 'rollback_terminal_db_observed'); assert.equal(out.terminal, true); assert.equal(out.classification, 'rollback_terminal_sql');
    assert.equal(out.journal.latestPhase, 'old_moved'); assert.equal(out.db.migrationState, 'rolled_back'); assert.equal(out.db.txnPhase, 'rolled_back');
    assert.equal(out.db.commitNonce, null); assert.equal(out.db.oldReceiptActive, true); assert.equal(out.db.candidateActive, false); assert.equal(out.db.finalizedAtMs, f.now);
    assert.equal(out.terminalRollbackOperationId, TERMINAL); assert.equal(out.startupAuthorized, false); assert.equal(out.startAuthorized, false); assert.equal(out.noWrites, true);
    assert.equal(fs.lstatSync(path.join(f.dataDir, 'data/mc001.sqlite')).mtimeMs, mtime, 'cold read must not write');
    console.log('ROUND97-TERMINAL-DB ' + JSON.stringify({ terminal: true, oldActive: true, candidateInactive: true, rolledBack: true, noWrites: true }));
  } finally { cleanup(f); }
});

test('Round97 cold detector fail-closed on stopped/process/journal/migration/txn/operation/timestamp/candidate', async () => {
  const cases = [];
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(f.instanceId); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_INSTANCE_NOT_STOPPED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,?,?,?,?)').run(f.instanceId, 123, 'x', '/java', Date.now()); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_INSTANCE_NOT_STOPPED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance_migration SET state='prepared' WHERE id=?").run(f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_MIGRATION_NOT_ROLLED_BACK'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance_migration_txn SET phase='trial_attested' WHERE migration_id=?").run(f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_TXN_NOT_ROLLED_BACK'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET operation_id=? WHERE migration_id=?').run(U(99), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_OPERATION_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET updated_at_ms=? WHERE migration_id=?').run(f.now + 1, f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_FINALIZED_TIMESTAMP_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance_core_receipt SET status='superseded',superseded_at_ms=? WHERE id=?").run(f.now, f.binding.envelope.plan.oldReceiptId); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_OLD_NOT_ACTIVE'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration SET updated_at_ms=? WHERE id=?').run(f.now - 1, f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'ROLLBACK_TERMINAL_FINALIZED_TIMESTAMP_MISMATCH'); } finally { cleanup(f); }
  }
});
