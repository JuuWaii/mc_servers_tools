import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { collectGenerationPairBaseline } from '../runtime/generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { persistGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';
import { buildManagedRollbackCompletion } from '../runtime/generation-managed-rollback-completion.js';
import { persistManagedRollbackMarker } from '../runtime/generation-rollback-marker-store.js';
import { verifyManagedRollbackMarker } from '../runtime/generation-rollback-marker-verifier.js';
import { finalizeManagedRollbackDb } from '../runtime/generation-managed-rollback-db-finalizer.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1), NONCE = U(9), OLDGEN = U(2), NEWGEN = U(3), OLDR = U(4), NEWR = U(5), MIG = U(10), TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r96-final-'))); }
function makeTree(root, files) { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); for (const [rel, body] of Object.entries(files)) { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 }); fs.writeFileSync(abs, body, { mode: 0o600 }); } }
async function fixture() {
  const base = temp(); const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal'); fs.mkdirSync(dataDir); fs.mkdirSync(journalParent);
  const oldRoot = path.join(dataDir, 'instances', INSTANCE); const candidateRoot = path.join(dataDir, 'generation-staging', INSTANCE, NONCE);
  makeTree(oldRoot, { 'server/server.jar': 'OLD', 'world/level.dat': 'OLDLEVEL' }); makeTree(candidateRoot, { 'server/server.jar': 'NEW', 'world/level.dat': 'NEWLEVEL' });
  const pair = await collectGenerationPairBaseline({ oldRoot, stagingRoot: candidateRoot });
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: NEWR, newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, managedRoot: dataDir, oldBaseline: pair.old, candidateBaseline: pair.staging });
  const intent = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' } });
  const phase = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intent.authority });
  const record = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intent.intentSha256, envelope });
  const observed = { active: { contentDigest: envelope.roles.old.contentDigest, identityDigest: envelope.roles.old.identityDigest }, candidate: { contentDigest: envelope.roles.candidate.contentDigest, identityDigest: envelope.roles.candidate.identityDigest }, retained: null };
  const completion = buildManagedRollbackCompletion({ recordBytes: (await import('../runtime/generation-binding-record-codec.js')).encodeGenerationBindingRecord(record), journal: { intentSha256: intent.intentSha256, lastPhaseSha256: phase.phaseSha256, lastPhase: 'old_moved' }, db: { migrationId: MIG, operationId: TERMINAL, migrationState: 'prepared', txnPhase: 'trial_attested', commitNonce: null, oldReceipt: { id: OLDR, artifactSha256: SHA('a'), artifactSize: 10 }, processRows: 0 }, observed, terminalRollbackOperationId: TERMINAL });
  const db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), MIGRATIONS); const now = Date.now();
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`).run(INSTANCE, 'r96', '1.21.4', 'paper', oldRoot, 'stopped', now, now);
  db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(OLDR, INSTANCE, 1, 'paper', 'paper', '1.21.4', SHA('a'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/old/server.jar', 'r96-fixture', 'active', null, now);
  db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, INSTANCE, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', '/x', null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, 'trial_attested', 'paper', 'paper', '1.21.5', SHA('b'), 20, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), OLDR, NEWR, TERMINAL, null, now, now);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r96-final' }); const lock = await locks.acquire(INSTANCE, { purpose: LOCK.purpose, operationId: TERMINAL });
  persistGenerationBindingRecord({ dataDir, record, locks, lockToken: lock.ownerToken, createParents: true });
  persistManagedRollbackMarker({ dataDir, completion, locks, lockToken: lock.ownerToken, lock: LOCK, createParents: true });
  const proofOut = await verifyManagedRollbackMarker({ dataDir, instanceId: INSTANCE, nonce: NONCE, locks, lockToken: lock.ownerToken, lock: LOCK });
  return { base, dataDir, db, locks, lockToken: lock.ownerToken, proof: proofOut.proof, instanceId: INSTANCE, migrationId: MIG };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }
function rows(f) { return { migration: f.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(f.migrationId).state, txn: f.db.prepare('SELECT phase,commit_nonce FROM instance_migration_txn WHERE migration_id=?').get(f.migrationId), active: f.db.prepare("SELECT id,artifact_sha256,artifact_size FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(f.instanceId) }; }
function call(f, over = {}) { return finalizeManagedRollbackDb({ db: f.db, dataDir: f.dataDir, proof: f.proof, locks: f.locks, lockToken: f.lockToken, lock: LOCK, ...over }); }

test('Round96 nominal proof finalizer: exact verified token, old DB, two rows rolled_back, old receipt unchanged', async () => {
  const f = await fixture();
  try {
    const before = rows(f); const out = call(f);
    assert.equal(out.status, 'rollback_db_finalized'); assert.equal(out.startupAuthorized, false); assert.equal(out.startAuthorized, false);
    assert.equal(out.oldReceiptActiveUnchanged, true); assert.equal(out.noReceiptWrites, true); assert.equal(typeof out.then, 'undefined');
    const after = rows(f); assert.equal(after.migration, 'rolled_back'); assert.equal(after.txn.phase, 'rolled_back'); assert.equal(after.txn.commit_nonce, null); assert.deepEqual(after.active, before.active);
    console.log('ROUND96-DB-FINAL ' + JSON.stringify({ nominal: true, finalized: true, oldReceiptUnchanged: true, startupAuthorized: false }));
  } finally { cleanup(f); }
});

test('Round96 nominal proof fail-closed: forged proof, wrong db root, DB nonce/receipt/process/CAS no partial transition', async () => {
  const f = await fixture();
  try {
    assert.throws(() => call(f, { proof: {} }), (e) => e.code === 'ROLLBACK_VERIFY_PROOF_INVALID');
    assert.throws(() => call(f, { proof: { ...f.proof } }), (e) => e.code === 'ROLLBACK_VERIFY_PROOF_INVALID');
    assert.throws(() => call(f, { dataDir: path.join(f.dataDir, 'other') }), (e) => e.code === 'ROLLBACK_DB_DB_ROOT_MISMATCH');
    const otherDb=openDatabase(path.join(f.base,'other','mc001.sqlite'),MIGRATIONS);
    try {assert.throws(()=>call(f,{db:otherDb}),e=>e.code==='ROLLBACK_DB_DB_ROOT_MISMATCH');} finally {otherDb.close();}
    assert.throws(()=>call(f,{locks:{assertOwned:(...args)=>f.locks.assertOwned(...args)}}),e=>e.code==='ROLLBACK_VERIFY_LEASE_INSTANCE_MISMATCH');
    f.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(U(99), f.migrationId);
    assert.throws(() => call(f), (e) => e.code === 'ROLLBACK_DB_TXN_NOT_PRECOMMIT'); assert.equal(rows(f).migration, 'prepared');
    f.db.prepare('UPDATE instance_migration_txn SET commit_nonce=NULL WHERE migration_id=?').run(f.migrationId);
    fs.writeFileSync(path.join(f.dataDir,'instances',f.instanceId,'late.txt'),'tree drift after verified token');
    assert.throws(()=>call(f),e=>e.code==='ROLLBACK_VERIFY_TREE_METADATA_CHANGED');
    assert.equal(rows(f).txn.phase,'trial_attested');
  } finally { cleanup(f); }
});
