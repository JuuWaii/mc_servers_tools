import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { buildPreFirstWritePublicationPlan } from '../runtime/generation-pre-first-write-evidence.js';
import { capturePreFirstWriteEvidence } from '../runtime/generation-pre-first-write-capture.js';
import { produceFirstWriteBinding } from '../runtime/generation-first-write-binding.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r83-bind-'))); }
function tree(root) { fs.mkdirSync(path.join(root, 'world'), { recursive: true }); fs.writeFileSync(path.join(root, 'world/level.dat'), 'LEVEL'); }
async function fixture() {
  const base = temp(); const oldRoot = path.join(base, 'old'); const candidateRoot = path.join(base, 'candidate');
  fs.mkdirSync(oldRoot); fs.mkdirSync(candidateRoot); tree(oldRoot); tree(candidateRoot);
  const db = openDatabase(path.join(base, 'data/mc001.sqlite'), MIGRATIONS);
  const instances = new InstanceRepository(db); const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r83-parent' });
  const instanceId = U(1);
  instances.insert({ id: instanceId, name: 'r83', mcVersion: '1.25.0', core: 'vanilla', rootDir: base, state: 'stopped', port: 37301, createdAtMs: Date.now(), updatedAtMs: Date.now() });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true, now: () => Date.now() });
  const oldReceipt = receipts.recordFixture({ instanceId, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.25.0', artifactSha256: SHA('a'), artifactSize: 10, artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/server.jar' });
  const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r83-op' });
  const os = fs.lstatSync(oldRoot), cs = fs.lstatSync(candidateRoot);
  const plan = buildPreFirstWritePublicationPlan({
    instanceId,
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: oldReceipt.receiptId, newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: oldReceipt.receiptId, artifactSha256: SHA('a'), rootRealpath: oldRoot, dev: os.dev, ino: os.ino },
      candidate: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: candidateRoot, dev: cs.dev, ino: cs.ino },
    },
    lock: { operationId: 'r83-op', purpose: 'core-write' },
  });
  const captured = await capturePreFirstWriteEvidence({ plan, locks, lockToken: lock.ownerToken, worldRelPath: 'world' });
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(10), instanceId, '1.25.0', 'vanilla', '1.25.0', '1.25.0', 'paper', '1.25.0', 'prepared', candidateRoot, null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(10), 'promoted', 'paper', 'paper', '1.25.0', SHA('b'), 10, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), oldReceipt.receiptId, U(5), 'r83-op', null, now, now);
  return { base, db, locks, lockToken: lock.ownerToken, instanceId, plan, evidence: captured.evidence };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('Round83 producer/readback binds candidate receipt + no JVM first-write in one read transaction/lock; non-authorizing', async () => {
  const f = await fixture();
  try {
    const out = produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken });
    assert.equal(out.status, 'bound_unproven'); assert.equal(out.candidateReceipt.id, f.plan.journal.newReceiptId);
    assert.equal(out.candidateReceipt.published, false);
    assert.equal(out.retainedOldReceipt.active, true);
    assert.equal(out.jvmFirstWrite.allowed, false); assert.equal(out.jvmFirstWrite.processRows, 0);
    assert.equal(out.fs.unproven, true); assert.equal(out.fs.finalAccepted, false);
    assert.equal(out.dbTransaction.sameTransaction, true); assert.equal(out.dbTransaction.snapshotOnly, true); assert.equal(out.dbTransaction.readOnly, true); assert.equal(out.dbTransaction.writeAuthorization, false); assert.equal(out.readback.sameLock, true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    assert.equal(f.db.prepare('SELECT count(*) c FROM instance_core_receipt WHERE status=\'active\'').get().c, 1);
    console.log('ROUND83-BINDING ' + JSON.stringify({ bound: true, candidateReceipt: true, jvmDenied: true, unprovenFS: true, sameTransaction: true, sameLock: true, authorization: false }));
  } finally { cleanup(f); }
});

test('Round83 fails closed on no pending DB, JVM row, missing candidate transaction, or wrong lock', async () => {
  {
    const f = await fixture();
    try {
      f.db.prepare('UPDATE instance_migration_txn SET phase=\'receipt_committed\', commit_nonce=? WHERE migration_id=?').run(f.plan.journal.nonce, U(10));
      assert.throws(() => produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'GENERATION_BINDING_DB_STATE_INVALID');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      f.db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,?,?,?,?)').run(f.instanceId, 123, 'x', '/java', Date.now());
      assert.throws(() => produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'GENERATION_BINDING_JVM_PRESENT');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      f.db.prepare('DELETE FROM instance_migration_txn WHERE migration_id=?').run(U(10));
      assert.throws(() => produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'GENERATION_BINDING_TXN_UNPROVEN_REQUIRED');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const wrapper = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } };
      assert.throws(() => produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: wrapper, lockToken: f.lockToken }), (e) => e.code === 'GENERATION_BINDING_LOCK_MISMATCH');
    } finally { cleanup(f); }
  }
});


test('Round83 candidate receipt migration_id/status allowlist and instance stopped/crashed state', async () => {
  const insertCandidate = (f, { status = 'superseded', migrationId = U(10), supersededAt = Date.now() }) => f.db.prepare(`INSERT INTO instance_core_receipt
    (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_sha1,artifact_size,artifact_path_relative,artifact_source_url,installer_version,install_operation_id,launch_flags_json,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.plan.journal.newReceiptId, f.instanceId, 1, 'paper', 'paper', '1.25.0', f.plan.slots.candidate.artifactSha256, null, 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'r83-fixture', null, '[]', status, migrationId, Date.now(), supersededAt);
  {
    const f = await fixture();
    try {
      insertCandidate(f, { status: 'superseded', migrationId: U(10), supersededAt: Date.now() });
      const out = produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken });
      assert.equal(out.candidateReceipt.rowPresent, true); assert.equal(out.candidateReceipt.published, false);
    } finally { cleanup(f); }
  }
  for (const status of ['pending']) {
    const f = await fixture();
    try {
      insertCandidate(f, { status, migrationId: U(10), supersededAt: null });
      assert.throws(() => produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'GENERATION_BINDING_CANDIDATE_RECEIPT_INVALID');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      insertCandidate(f, { status: 'superseded', migrationId: U(99), supersededAt: Date.now() });
      assert.throws(() => produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'GENERATION_BINDING_CANDIDATE_RECEIPT_INVALID');
    } finally { cleanup(f); }
  }
  for (const state of ['running', 'starting']) {
    const f = await fixture();
    try {
      f.db.prepare('UPDATE instance SET state=? WHERE id=?').run(state, f.instanceId);
      assert.throws(() => produceFirstWriteBinding({ db: f.db, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'GENERATION_BINDING_INSTANCE_STATE_INVALID');
    } finally { cleanup(f); }
  }
});
