import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { persistGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';
import { observeManagedGenerationRecord } from '../runtime/generation-binding-record-observer.js';
import { captureManagedGenerationPrecommit } from '../runtime/generation-managed-precommit.js';
import { decodeManagedBaselineEnvelope, encodeManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { resolveManagedGenerationDbBinding } from '../runtime/generation-managed-db-binding.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r92-dbbind-'))); }
async function fixture() {
  const dataDir = temp(); const journalParent = path.join(dataDir, 'generation-journal'); fs.mkdirSync(journalParent);
  const instanceId = U(1); const nonce = U(9); const migrationId = U(10);
  const instanceRoot = path.join(dataDir, 'instances', instanceId); fs.mkdirSync(instanceRoot, { recursive: true });
  const db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), MIGRATIONS);
  const now = Date.now();
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`).run(instanceId, 'r92', '1.21.4', 'paper', instanceRoot, 'stopped', now, now);
  db.prepare(`INSERT INTO instance_core_receipt
    (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(U(4), instanceId, 1, 'paper', 'paper', '1.21.4', SHA('a'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/old/server.jar', 'r92-fixture', 'active', null, now);
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migrationId, instanceId, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(dataDir, 'candidate'), null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(migrationId, 'trial_attested', 'paper', 'paper', '1.21.5', SHA('b'), 20, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), U(4), U(5), 'r92-op', null, now, now);
  const persisted = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId, nonce, oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5), phase: 'prepared' } });
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r92-parent' });
  const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r92-op' });
  return { dataDir, db, journalParent, instanceId, nonce, migrationId, lockToken: lock.ownerToken, locks, authority: persisted.authority };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.dataDir, { recursive: true, force: true }); }
function call(f, over = {}) { return resolveManagedGenerationDbBinding({ db: f.db, journalParent: f.journalParent, instanceId: f.instanceId, nonce: f.nonce, authority: f.authority, migrationId: f.migrationId, locks: f.locks, lockToken: f.lockToken, lock: { operationId: 'r92-op', purpose: 'core-write' }, ...over }); }

test('R92 composed capture binds real tree bytes to both receipts and never alters a peer', async()=>{
  const f=await fixture();
  const old=path.join(f.dataDir,'instances',f.instanceId,'server');
  const stage=path.join(f.dataDir,'generation-staging',f.instanceId,f.nonce,'server');
  const peer=path.join(f.dataDir,'instances',U(11));
  const digest=b=>createHash('sha256').update(b).digest('hex');
  try {
    for(const p of [old,stage,peer])fs.mkdirSync(p,{recursive:true});
    fs.writeFileSync(path.join(old,'server.jar'),'old runtime payload');
    fs.writeFileSync(path.join(stage,'server.jar'),'isolated candidate');
    fs.writeFileSync(path.join(peer,'unchanged.txt'),'B safe');
    const a=fs.readFileSync(path.join(old,'server.jar')),b=fs.readFileSync(path.join(stage,'server.jar'));
    f.db.prepare('UPDATE instance_core_receipt SET artifact_sha256=?,artifact_size=? WHERE id=?').run(digest(a),a.length,U(4));
    f.db.prepare('UPDATE instance_migration_txn SET artifact_sha256=?,candidate_jar_sha256=?,artifact_size=? WHERE migration_id=?').run(digest(b),digest(b),b.length,f.migrationId);
    const take=()=>captureManagedGenerationPrecommit({...f,lock:{operationId:'r92-op',purpose:'core-write'}});
    const before=f.db.prepare('SELECT * FROM instance_migration_txn').all();
    const proof=await take();
    const packed=encodeManagedBaselineEnvelope(proof.envelope);
    assert.deepEqual(decodeManagedBaselineEnvelope(packed,{expectedPlan:proof.envelope.plan}),proof.envelope);
    assert.equal(proof.durableBinding,false);
    assert.equal(proof.publicationAuthorized,false);
    assert.equal(proof.envelope.plan.newArtifactSha256,digest(b));
    assert.equal(packed.includes(f.dataDir),false);
    assert.deepEqual(f.db.prepare('SELECT * FROM instance_migration_txn').all(),before);
    assert.equal(fs.readFileSync(path.join(peer,'unchanged.txt'),'utf8'),'B safe');
    const record=buildGenerationBindingRecord(proof);
    const saved=persistGenerationBindingRecord({...f,record,createParents:true});
    assert.equal(saved.status,'persisted');
    const params={dataDir:f.dataDir,instanceId:f.instanceId,nonce:f.nonce};
    f.db.close();
    const observed=await observeManagedGenerationRecord(params);
    assert.equal(observed.status,'binding_record_observed_matching');
    assert.equal(observed.recordSha256,saved.recordSha256);
    assert.equal(observed.leaseHeld,false);
    assert.equal(observed.startAuthorized,false);
    const mutator=openDatabase(path.join(f.dataDir,'data','mc001.sqlite'),MIGRATIONS);
    try {
      mutator.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(U(17),f.migrationId);
      await assert.rejects(()=>observeManagedGenerationRecord(params),e=>e.code==='BINDING_OBSERVER_DB_MISMATCH');
      mutator.prepare('UPDATE instance_migration_txn SET commit_nonce=NULL WHERE migration_id=?').run(f.migrationId);
    } finally{mutator.close();}
    fs.writeFileSync(path.join(stage,'server.jar'),Buffer.alloc(b.length,42));
    await assert.rejects(()=>observeManagedGenerationRecord(params),e=>e.code==='BINDING_OBSERVER_ARTIFACT_MISMATCH');
    assert.equal(fs.readFileSync(path.join(peer,'unchanged.txt'),'utf8'),'B safe');
  }finally{cleanup(f);}
});

test('Round92 DB precommit facts bind journal/pending txn/receipts/no-JVM; read-only/no authority', async () => {
  const f = await fixture();
  try {
    const before = { receipts: f.db.prepare('SELECT count(*) c FROM instance_core_receipt').get().c, txn: f.db.prepare('SELECT count(*) c FROM instance_migration_txn').get().c };
    const out = await call(f);
    assert.equal(out.status, 'managed_db_precommit_facts');
    assert.equal(out.journal.nonce, f.nonce); assert.equal(out.db.txnPhase, 'trial_attested'); assert.equal(out.db.commitNonce, null);
    assert.equal(out.db.oldReceipt.id, U(4)); assert.equal(out.db.newReceipt.id, U(5)); assert.equal(out.db.newReceipt.artifactSha256, SHA('b'));
    assert.equal(out.checks.commitNonceReservedNull, true); assert.equal(out.checks.oldReceiptMatch, true); assert.equal(out.checks.newProposedIdHashMatch, true);
    assert.equal(out.checks.stopped, true); assert.equal(out.checks.noProcess, true);
    assert.equal(out.noWrites, true); assert.equal(out.authorization, false); assert.equal(out.startAuthorized, false);
    assert.deepEqual({ receipts: f.db.prepare('SELECT count(*) c FROM instance_core_receipt').get().c, txn: f.db.prepare('SELECT count(*) c FROM instance_migration_txn').get().c }, before);
    console.log('ROUND92-DBBIND ' + JSON.stringify({ bound: true, commitNull: true, noJvm: true, noWrites: true, authorization: false }));
  } finally { cleanup(f); }
});

test('Round92 DB precommit facts fail closed on nonce/txn/receipt/hash/state/process/lock/authority', async () => {
  const cases = [];
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(U(9), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_COMMIT_NONCE_RESERVED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance_migration_txn SET phase='receipt_committed' WHERE migration_id=?").run(f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_TXN_STATE_INVALID'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET new_receipt_id=? WHERE migration_id=?').run(U(99), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_NEW_RECEIPT_ID_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET artifact_sha256=? WHERE migration_id=?').run(SHA('c'), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_NEW_HASH_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET operation_id=? WHERE migration_id=?').run('other-op', f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_OPERATION_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const now = Date.now();
      f.db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(20), f.instanceId, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'switched', '/x', null, '{}', now, now);
      f.db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(20), 'receipt_committed', 'paper', 'paper', '1.21.5', SHA('c'), 10, 'https://fill-data.papermc.io/v1/objects/old/server.jar', SHA('c'), U(4), U(21), 'r92-op', U(22), now, now);
      await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_OTHER_MIGRATION_PRESENT');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('UPDATE instance_migration_txn SET artifact_size=0 WHERE migration_id=?').run(f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_NEW_SIZE_INVALID'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance SET core='vanilla' WHERE id=?").run(f.instanceId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_METADATA_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      await appendGenerationPhase({ journalParent: f.journalParent, instanceId: f.instanceId, nonce: f.nonce, phase: 'old_moved', authority: f.authority });
      await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_JOURNAL_PHASE_INVALID');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      await appendGenerationPhase({ journalParent: f.journalParent, instanceId: f.instanceId, nonce: f.nonce, phase: 'old_moved', authority: f.authority });
      await appendGenerationPhase({ journalParent: f.journalParent, instanceId: f.instanceId, nonce: f.nonce, phase: 'new_installed', authority: f.authority });
      await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_JOURNAL_PHASE_INVALID');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const now = Date.now();
      f.db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(30), f.instanceId, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'rolled_back', '/x', null, '{}', now, now);
      f.db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(30), 'rolled_back', 'paper', 'paper', '1.21.5', SHA('d'), 10, 'https://fill-data.papermc.io/v1/objects/old/server.jar', SHA('d'), U(4), U(31), 'r92-op', null, now, now);
      const out = await call(f); assert.equal(out.status, 'managed_db_precommit_facts');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(f.instanceId); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_INSTANCE_STATE_INVALID'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,?,?,?,?)').run(f.instanceId, 123, 'x', '/java', Date.now()); await assert.rejects(() => call(f), (e) => e.code === 'GENERATION_DB_BINDING_PROCESS_PRESENT'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { await assert.rejects(() => call(f, { authority: null }), (e) => e.code === 'GENERATION_DB_BINDING_INTENT_NOT_DURABLE'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { const mismatch = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } }; await assert.rejects(() => call(f, { locks: mismatch }), (e) => e.code === 'GENERATION_DB_BINDING_LOCK_MISMATCH'); } finally { cleanup(f); }
  }
});
