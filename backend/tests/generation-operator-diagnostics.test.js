import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { diagnoseManagedGeneration } from '../runtime/generation-operator-diagnostics.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function ids(n = 0) { return { instanceId: U(1 + n), nonce: U(9 + n), oldGenerationId: U(2 + n), newGenerationId: U(3 + n), oldReceiptId: U(4 + n), newReceiptId: U(5 + n), migrationId: U(6 + n) }; }
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r87-diag-'))); }
function setupDb(dir, i) {
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const service = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = service.create({ name: `r87-${i.instanceId}`, mcVersion: '1.21.4', core: 'paper', port: 37601 + Math.floor(Math.random() * 500) });
  i.instanceId = instance.id;
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(i.migrationId, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(dir, 'candidate'), null, '{}', now, now);
  db.prepare(`INSERT INTO instance_core_receipt
    (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(i.oldReceiptId, instance.id, 1, 'paper', 'paper', '1.21.4', SHA('a'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/old/server.jar', 'r87-fixture', 'active', null, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(i.migrationId, 'promoted', 'paper', 'paper', '1.21.5', SHA('b'), 10, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), i.oldReceiptId, i.newReceiptId, 'r87-op', null, now, now);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r87-parent' });
  return { db, instance, locks };
}
async function journal(root, i, phases = []) {
  fs.mkdirSync(root, { recursive: true });
  const p = await persistGenerationIntent({ journalParent: root, intent: { schemaVersion: 1, instanceId: i.instanceId, nonce: i.nonce, oldGenerationId: i.oldGenerationId, newGenerationId: i.newGenerationId, oldReceiptId: i.oldReceiptId, newReceiptId: i.newReceiptId, phase: 'prepared' } });
  for (const phase of phases) await appendGenerationPhase({ journalParent: root, instanceId: i.instanceId, nonce: i.nonce, phase, authority: p.authority });
  return p;
}
function finalizeDb(s, i) {
  const now = Date.now();
  s.db.prepare("UPDATE instance_core_receipt SET status='superseded', superseded_at_ms=? WHERE id=?").run(now, i.oldReceiptId);
  s.db.prepare(`INSERT INTO instance_core_receipt
    (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(i.newReceiptId, s.instance.id, 1, 'paper', 'paper', '1.21.5', SHA('b'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'r87-fixture', 'active', i.migrationId, now);
  s.db.prepare("UPDATE instance_migration SET state='switched' WHERE id=?").run(i.migrationId);
  s.db.prepare("UPDATE instance_migration_txn SET phase='receipt_committed', commit_nonce=? WHERE migration_id=?").run(i.nonce, i.migrationId);
  s.db.prepare("UPDATE instance SET core='paper', mc_version='1.21.5', core_version='1.21.5' WHERE id=?").run(s.instance.id);
}
function cleanup(s, dir) { try { s.db.close(); } catch { /* ignore */ } fs.rmSync(dir, { recursive: true, force: true }); }

test('Round87 operator diagnostics: pending/db-old stays pending, no paths/no recovery; exact lease', async () => {
  const dir = temp(); const i = ids(); const s = setupDb(dir, i); const root = path.join(dir, 'journal');
  try {
    await journal(root, i);
    const lock = await s.locks.acquire(i.instanceId, { purpose: 'core-write', operationId: 'r87-op' });
    const out = await diagnoseManagedGeneration({ db: s.db, instanceId: i.instanceId, journalRoot: root, locks: s.locks, lockToken: lock.ownerToken, lock: { operationId: 'r87-op', purpose: 'core-write' } });
    assert.equal(out.classification, 'pending_generation'); assert.equal(out.gate.reason, 'PENDING_GENERATION');
    assert.equal(out.automaticRecovery, false); assert.equal(out.recommendation, 'OPERATOR_REVIEW');
    assert.equal('dryRun' in out, false, 'no caller dryRun masquerading');
    assert.equal(out.pathDisclosure, false); assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.recoveryAuthorized, false);
    assert.equal(JSON.stringify(out).includes(dir), false, 'no path disclosure');
    const mismatch = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } };
    await assert.rejects(() => diagnoseManagedGeneration({ db: s.db, instanceId: i.instanceId, journalRoot: root, locks: mismatch, lockToken: lock.ownerToken, lock: { operationId: 'r87-op', purpose: 'core-write' } }), (e) => e.code === 'GENERATION_DIAG_LOCK_MISMATCH');
    let checks = 0;
    const lost = { assertOwned(...args) {
      if (++checks === 2) throw Object.assign(new Error('probe lease lost'), {code:'LOCK_LOST'});
      return s.locks.assertOwned(...args);
    } };
    await assert.rejects(() => diagnoseManagedGeneration({ db:s.db,instanceId:i.instanceId,journalRoot:root,locks:lost,lockToken:lock.ownerToken,lock:{operationId:'r87-op',purpose:'core-write'} }), e=>e.code==='GENERATION_DIAG_LOCK_LOST');
    assert.equal(checks,2);
  } finally { cleanup(s, dir); }
});

test('Round87 operator diagnostics: completed-but-unproven is classified, no auto-recovery/path', async () => {
  const dir = temp(); const i = ids(30); const s = setupDb(dir, i); const root = path.join(dir, 'journal');
  try {
    await journal(root, i, ['old_moved', 'new_installed', 'db_committed']);
    finalizeDb(s, i);
    const lock = await s.locks.acquire(i.instanceId, { purpose: 'core-write', operationId: 'r87-op' });
    const out = await diagnoseManagedGeneration({ db: s.db, instanceId: i.instanceId, journalRoot: root, locks: s.locks, lockToken: lock.ownerToken, lock: { operationId: 'r87-op', purpose: 'core-write' } });
    assert.equal(out.classification, 'completed_but_unproven'); assert.equal(out.gate.reason, 'FINALIZED_UNPROVEN');
    assert.equal(out.gate.db, 'new_committed'); assert.equal(out.gate.phase, 'db_committed');
    assert.equal('dryRun' in out, false, 'no caller dryRun field');
    assert.equal(out.automaticRecovery, false); assert.equal(out.futureGate.automaticAllow, false); assert.equal(out.futureGate.requiresFilesystemWitness, true);
    assert.equal(JSON.stringify(out).includes(dir), false);
    console.log('ROUND87-DIAG ' + JSON.stringify({ pending: true, completedUnproven: true, noPaths: true, automaticRecovery: false }));
  } finally { cleanup(s, dir); }
});


test('Round87 diagnostics: clear/evidence/mismatch are generic blocked without evidence masquerade', async () => {
  {
    const dir = temp();
    const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
    let s;
    try {
      const bus = new EventBus({ bufferSize: 10 }); const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
      const service = new InstanceService({ instances, audit, bus, dataDir: dir });
      const instance = service.create({ name: 'r87-clear', mcVersion: '1.21.4', core: 'paper', port: 37701 });
      const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r87-clear' });
      const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'r87-op' });
      const root = path.join(dir, 'journal'); fs.mkdirSync(root);
      const out = await diagnoseManagedGeneration({ db, instanceId: instance.id, journalRoot: root, locks, lockToken: lock.ownerToken, lock: { operationId: 'r87-op', purpose: 'core-write' } });
      assert.equal(out.classification, 'clear_no_generation'); assert.equal(out.gate.reason, 'NO_INTENT');
      s = { db };
    } finally { try { db.close(); } catch { /* ignore */ } fs.rmSync(dir, { recursive: true, force: true }); }
  }
  {
    const dir = temp(); const i = ids(70); const s = setupDb(dir, i); const root = path.join(dir, 'journal'); fs.mkdirSync(root);
    try {
      const evidDir = path.join(root, i.instanceId); fs.mkdirSync(evidDir, { recursive: true });
      const ev = path.join(evidDir, `${U(99)}.pre-first-write.json`); fs.writeFileSync(ev, '{}'); fs.chmodSync(ev, 0o444);
      const lock = await s.locks.acquire(i.instanceId, { purpose: 'core-write', operationId: 'r87-op' });
      const out = await diagnoseManagedGeneration({ db: s.db, instanceId: i.instanceId, journalRoot: root, locks: s.locks, lockToken: lock.ownerToken, lock: { operationId: 'r87-op', purpose: 'core-write' } });
      assert.equal(out.classification, 'blocked_generation'); assert.equal(out.gate.reason, 'EVIDENCE_WITHOUT_INTENT');
    } finally { cleanup(s, dir); }
  }
  {
    const dir = temp(); const i = ids(80); const s = setupDb(dir, i); const root = path.join(dir, 'journal');
    try {
      await journal(root, i);
      const ev = path.join(root, i.instanceId, `${U(98)}.pre-first-write.json`); fs.writeFileSync(ev, '{}'); fs.chmodSync(ev, 0o444);
      const lock = await s.locks.acquire(i.instanceId, { purpose: 'core-write', operationId: 'r87-op' });
      const out = await diagnoseManagedGeneration({ db: s.db, instanceId: i.instanceId, journalRoot: root, locks: s.locks, lockToken: lock.ownerToken, lock: { operationId: 'r87-op', purpose: 'core-write' } });
      assert.equal(out.classification, 'blocked_generation'); assert.equal(out.gate.reason, 'EVIDENCE_INTENT_MISMATCH');
    } finally { cleanup(s, dir); }
  }
});
