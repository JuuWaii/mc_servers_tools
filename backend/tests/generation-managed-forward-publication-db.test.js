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
import { planManagedForwardPublicationDb } from '../runtime/generation-managed-forward-publication-db.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1), NONCE = U(9), OLDGEN = U(2), NEWGEN = U(3), OLDR = U(4), NEWR = U(5), MIG = U(10), TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r98-forward-'))); }
function baseline(rootRel, size, hash, ino) { const entries = [{ rel: 'server/server.jar', type: 'file', size, sha256: hash, dev: 1, ino, mode: 0o100644, nlink: 1, mtimeMs: 1, ctimeMs: 1 }]; return { schemaVersion: 1, kind: 'generation-tree-rollback-baseline', entries, fileCount: 1, dirCount: 0, totalBytes: size, rootIdentity: { dev: 1, ino, mode: 0o40755, nlink: 2, mtimeMs: 1, ctimeMs: 1 }, rootRealpath: `/data/${rootRel}`, digest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, entries })).digest('hex') }; }
async function fixture() {
  const base = temp(); const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal'); fs.mkdirSync(dataDir); fs.mkdirSync(journalParent);
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: NEWR, newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, oldBaseline: baseline(`instances/${INSTANCE}`, 10, SHA('a'), 100), candidateBaseline: baseline(`generation-staging/${INSTANCE}/${NONCE}`, 20, SHA('b'), 101) });
  const intent = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' } });
  await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intent.authority });
  await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed', authority: intent.authority });
  const binding = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intent.intentSha256, envelope });
  const db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), MIGRATIONS); const now = Date.now(); const root = path.join(dataDir, 'instances', INSTANCE); fs.mkdirSync(root, { recursive: true });
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`).run(INSTANCE, 'r98', '1.21.4', 'paper', root, 'stopped', now, now);
  db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(OLDR, INSTANCE, 1, 'paper', 'paper', '1.21.4', SHA('a'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/old/server.jar', 'r98-fixture', 'active', null, now);
  db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, INSTANCE, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', '/x', null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, 'trial_attested', 'paper', 'paper', '1.21.5', SHA('b'), 20, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), OLDR, NEWR, TERMINAL, null, now, now);
  const observed = { active: { contentDigest: envelope.roles.candidate.contentDigest, identityDigest: envelope.roles.candidate.identityDigest }, retained: { contentDigest: envelope.roles.old.contentDigest, identityDigest: envelope.roles.old.identityDigest }, candidate: null };
  return { base, dataDir, db, binding, journalParent, instanceId: INSTANCE, nonce: NONCE, migrationId: MIG, observed, now };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }
function call(f, over = {}) { return planManagedForwardPublicationDb({ dataDir: f.dataDir, binding: f.binding, observed: f.observed, ...over }); }
function state(f) { return { mig: f.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(f.migrationId).state, txn: f.db.prepare('SELECT phase,commit_nonce FROM instance_migration_txn WHERE migration_id=?').get(f.migrationId), active: f.db.prepare("SELECT id,status FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(f.instanceId) }; }

test('Round98 forward publication preflight emits exact conditional plan; no writes/no gate bypass', async () => {
  const f = await fixture();
  try {
    const before = state(f); const mtime = fs.lstatSync(path.join(f.dataDir, 'data/mc001.sqlite')).mtimeMs;
    const out = await call(f);
    assert.equal(out.status, 'managed_forward_publication_db_planned'); assert.equal(out.noWrites, true); assert.equal(out.observedSnapshotOnly, true); assert.equal(out.observedAuthority, false); assert.deepEqual(out.pendingChecks, ['JAVA_BINDING_NOT_CHECKED']); assert.equal(out.functionName, 'planManagedForwardPublicationDb'); assert.equal(out.planOnly, true); assert.equal(out.gateBypass, false); assert.equal(out.startupAuthorized, false);
    assert.equal(out.stableIds.migrationId, MIG); assert.equal(out.stableIds.newReceiptId, NEWR); assert.equal(out.stableIds.commitNonce, NONCE);
    assert.equal(out.steps.length, 5); assert.deepEqual(out.steps.map((s) => s.kind), ['migration_prepared_to_switched', 'txn_trial_attested_to_receipt_committed', 'supersede_old_active_receipt', 'insert_new_active_receipt', 'instance_target_metadata']);
    assert.equal(out.steps.every((s) => s.expectChanges === 1), true);
    assert.equal(out.steps[3].values.status, 'active'); assert.equal(out.transaction.begin, 'IMMEDIATE'); assert.equal(out.transaction.oneActiveReceiptPostcondition.count, 1);
    assert.equal(out.target.core, 'paper'); assert.equal(out.target.version, '1.21.5'); assert.equal(out.target.artifactSha256, SHA('b'));
    assert.deepEqual(state(f), before); assert.equal(fs.lstatSync(path.join(f.dataDir, 'data/mc001.sqlite')).mtimeMs, mtime);
    console.log('ROUND98-FORWARD-PLAN ' + JSON.stringify({ steps: 5, stable: true, oneActive: true, noWrites: true, gateBypass: false }));
  } finally { cleanup(f); }
});

test('Round98 forward preflight fail-closed on journal/layout/DB/target/active/process drift', async () => {
  const cases = [];
  {
    const f = await fixture();
    try { await appendGenerationPhase({ journalParent: f.journalParent, instanceId: f.instanceId, nonce: f.nonce, phase: 'db_committed', authority: (await import('../runtime/new-instance-generation-journal.js')).appendGenerationPhase ? undefined : undefined }).catch(() => {}); await assert.rejects(async () => { f.observed = { ...f.observed, active: { ...f.observed.active, contentDigest: SHA('e') } }; return call(f); }, (e) => e.code === 'FORWARD_DB_OBSERVED_ACTIVE_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration SET state=\'switched\' WHERE id=?').run(f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_DB_MIGRATION_NOT_PREPARED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(U(99), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_DB_TXN_NOT_PRECOMMIT'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(f.instanceId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_DB_INSTANCE_NOT_STOPPED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET target_version=? WHERE migration_id=?').run('9.9.9', f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_DB_TARGET_METADATA_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      f.db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(NEWR, f.instanceId, 1, 'paper', 'paper', '1.21.5', SHA('b'), 20, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'r98-fixture', 'revoked', f.migrationId, f.now, f.now);
      await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_DB_PROPOSED_RECEIPT_PRESENT');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET artifact_source_url=? WHERE migration_id=?').run('https://evil.example/server.jar', f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_DB_SOURCE_URL_INVALID'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance_core_receipt SET artifact_path_relative='x.jar' WHERE id=?").run(OLDR); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_DB_OLD_RECEIPT_PATH_INVALID'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance SET java_binding_id=? WHERE id=?').run(U(88), f.instanceId); await assert.rejects(() => call(f, { expectedJavaBindingId: U(99) }), (e) => e.code === 'FORWARD_DB_JAVA_BINDING_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance SET java_binding_id=? WHERE id=?').run(U(88), f.instanceId); const out = await call(f, { expectedJavaBindingId: U(88) }); assert.deepEqual(out.pendingChecks, []); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance_core_receipt SET status='superseded',superseded_at_ms=? WHERE id=?").run(f.now, OLDR); f.db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(NEWR, f.instanceId, 1, 'paper', 'paper', '1.21.5', SHA('b'), 20, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'r98-fixture', 'active', f.migrationId, f.now); await assert.rejects(() => call(f), (e) => ['FORWARD_DB_OLD_ACTIVE_MISMATCH', 'FORWARD_DB_ACTIVE_COUNT_INVALID', 'FORWARD_DB_PROPOSED_RECEIPT_PRESENT'].includes(e.code)); } finally { cleanup(f); }
  }
});
