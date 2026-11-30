import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { prepareStartAttempt, claimStartAttempt, reserveFirstGenerationLaunch } from '../runtime/start-attempt-ledger.js';
import {
  beginGenerationSpawn, cancelGenerationSpawn, markGenerationReady, recordGenerationExit,
  recordGenerationSpawn, recoverGenerationLaunch,
} from '../runtime/generation-launch.js';
import { buildFirstLaunchConfigEvidence, encodeFirstLaunchConfigEvidence } from '../runtime/first-launch-config-evidence-codec.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const MID = '01a00000-0000-7000-8000-00000000e114';

function insertMigration(db, mid, instanceId) {
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, instanceId, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'switched', '/tmp/candidate', null, null, now, now);
  db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,candidate_jar_sha256,old_receipt_id,operation_id,java_runtime_id,java_snapshot_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, 'receipt_committed', 'paper', 'paper', '1.21.5', 'a'.repeat(64), 1, 'a'.repeat(64), 'old-receipt', 'op-config', 'rt21', '{}', now, now);
}
function insertConfigEvidence(db, mid, instanceId) {
  const sha = (c) => c.repeat(64);
  const record = buildFirstLaunchConfigEvidence({
    evidenceId: '01a00000-0000-7000-8000-00000000f001', instanceId, migrationId: mid,
    nonce: '01a00000-0000-7000-8000-00000000e115', originalOperationId: '01a00000-0000-7000-8000-0000000000f2',
    forwardEvidenceSha256: sha('a'), phaseTailSha256: sha('b'),
    sourceConfigSha256: sha('c'), sourceConfigSize: 1, trialConfigSha256: sha('d'), trialConfigSize: 1,
    targetConfigSha256: sha('e'), targetConfigSize: 1, nonConfigDigest: sha('f'),
    root: { dev: 1, ino: 2, mode: 0o40700 }, files: { count: 1, totalBytes: 1 }, createdAtMs: 1,
  });
  const encoded = encodeFirstLaunchConfigEvidence(record);
  db.prepare(`INSERT INTO instance_migration_first_launch_config_evidence
    (evidence_id,migration_id,instance_id,nonce,original_operation_id,forward_evidence_sha256,phase_tail_sha256,
     source_config_sha256,source_config_size,trial_config_sha256,trial_config_size,target_config_sha256,target_config_size,non_config_digest,payload_json,payload_sha256,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(record.evidenceId, mid, instanceId, record.nonce, record.originalOperationId,
    record.forwardEvidenceSha256, record.journal.phaseTailSha256, record.configs.sourceSha256, 1, record.configs.trialSha256, 1,
    record.configs.targetSha256, 1, record.nonConfigDigest, encoded.text, encoded.digest, 1);
  return encoded.digest;
}
function fixture(withConfigEvidence = true) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r114-ledger-')));
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const svc = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = svc.create({ name: 'start-ledger', mcVersion: '1.21.4', core: 'paper', port: 36501 });
  const other = svc.create({ name: 'other', mcVersion: '1.21.4', core: 'paper', port: 36502 });
  insertMigration(db, MID, instance.id);
  const configSha = withConfigEvidence ? insertConfigEvidence(db, MID, instance.id) : 'a'.repeat(64);
  const locks = new InstanceLocks({ db, bootId: 'r114-ledger' });
  return { dir, db, instance, other, locks, configSha };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.dir, { recursive: true, force: true }); }
const attemptId = '01a00000-0000-7000-8000-000000000114';
function prepArgs(f, extra = {}) { return { db: f.db, instanceId: f.instance.id, migrationId: MID, configEvidenceSha256: f.configSha, ...extra }; }
function claimArgs(f, extra = {}) { return { db: f.db, instanceId: f.instance.id, migrationId: MID, configEvidenceSha256: f.configSha, attemptId, ...extra }; }

test('once-ever migration-scoped prepare/claim under exact start lease; config evidence exact', async () => {
  const f = fixture();
  try {
    const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-start-1' });
    const prepared = prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock.ownerToken, attemptId }));
    assert.equal(prepared.state, 'prepared'); assert.equal(prepared.migrationId, MID); assert.equal(prepared.configEvidenceSha256, f.configSha);
    const claimed = claimStartAttempt(claimArgs(f, { locks: f.locks, lockToken: lock.ownerToken }));
    assert.equal(claimed.state, 'claimed'); assert.ok(claimed.claimedAtMs > 0);
    const row = f.db.prepare('SELECT * FROM instance_start_attempt WHERE id=?').get(attemptId);
    assert.equal(row.migration_id, MID); assert.equal(row.config_evidence_sha256, f.configSha); assert.equal(row.state, 'claimed');
    assert.throws(() => claimStartAttempt(claimArgs(f, { locks: f.locks, lockToken: lock.ownerToken })), (e) => e.code === 'START_ATTEMPT_ALREADY_CLAIMED');
    // Once-ever per migration; even a new operation cannot replay.
    await lock.release();
    const lock2 = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-start-2' });
    assert.throws(() => prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock2.ownerToken, attemptId: '01a00000-0000-7000-8000-000000000115' })), (e) => e.code === 'START_ATTEMPT_MIGRATION_EXISTS');
  } finally { cleanup(f); }
});

test('config evidence mismatch/migration instance mismatch; missing canonical evidence rejected', async () => {
  const f = fixture();
  try {
    const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-start-1' });
    assert.throws(() => prepareStartAttempt(prepArgs(f, { configEvidenceSha256: 'b'.repeat(64), locks: f.locks, lockToken: lock.ownerToken, attemptId })), (e) => e.code === 'START_ATTEMPT_CONFIG_EVIDENCE_MISMATCH');
    const otherMid = '01a00000-0000-7000-8000-00000000e116';
    insertMigration(f.db, otherMid, f.other.id);
    assert.throws(() => prepareStartAttempt(prepArgs(f, { migrationId: otherMid, locks: f.locks, lockToken: lock.ownerToken, attemptId })), (e) => e.code === 'START_ATTEMPT_MIGRATION_INSTANCE_MISMATCH');
    assert.throws(() => claimStartAttempt(claimArgs(f, { migrationId: otherMid, locks: f.locks, lockToken: lock.ownerToken })), (e) => e.code === 'START_ATTEMPT_NOT_FOUND');
    // Claim with wrong config evidence for an existing prepared row is rejected.
    prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock.ownerToken, attemptId }));
    assert.throws(() => claimStartAttempt(claimArgs(f, { configEvidenceSha256: 'b'.repeat(64), locks: f.locks, lockToken: lock.ownerToken })), (e) => e.code === 'START_ATTEMPT_EVIDENCE_MISMATCH');
  } finally { cleanup(f); }
  // Missing canonical evidence row is now mandatory-fail.
  const g = fixture(false);
  try {
    const lock = await g.locks.acquire(g.instance.id, { purpose: 'start', operationId: 'op-start-3' });
    assert.throws(() => prepareStartAttempt(prepArgs(g, { locks: g.locks, lockToken: lock.ownerToken, attemptId })), (e) => e.code === 'START_ATTEMPT_CONFIG_EVIDENCE_REQUIRED');
  } finally { cleanup(g); }
});

test('lease/purpose/operation/instance rules remain', async () => {
  const f = fixture();
  try {
    assert.throws(() => prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: 'missing', attemptId })), (e) => e.code === 'START_ATTEMPT_LOCK_LOST');
    const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-start-4' });
    assert.throws(() => claimStartAttempt(claimArgs(f, { locks: f.locks, lockToken: lock.ownerToken })), (e) => e.code === 'START_ATTEMPT_NOT_FOUND');
    const p = prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock.ownerToken, attemptId }));
    assert.equal(p.state, 'prepared');
    await lock.release();
    const lock2 = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-start-5' });
    assert.throws(() => claimStartAttempt(claimArgs(f, { locks: f.locks, lockToken: lock2.ownerToken })), (e) => e.code === 'START_ATTEMPT_OPERATION_MISMATCH');
    const otherLock = await f.locks.acquire(f.other.id, { purpose: 'start', operationId: 'op-other-1' });
    assert.throws(() => claimStartAttempt(claimArgs(f, { instanceId: f.other.id, locks: f.locks, lockToken: otherLock.ownerToken })), (e) => e.code === 'START_ATTEMPT_NOT_FOUND' || e.code === 'START_ATTEMPT_OPERATION_MISMATCH');
    await lock2.release(); await otherLock.release();
    const core = await f.locks.acquire(f.instance.id, { purpose: 'core-write', operationId: 'op-core' });
    assert.throws(() => prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: core.ownerToken, attemptId: '01a00000-0000-7000-8000-000000000116' })), (e) => e.code === 'START_ATTEMPT_LOCK_LOST');
  } finally { cleanup(f); }
});

test('requires switched migration, receipt_committed txn, stopped instance, no process, canonical evidence', async () => {
  // prepared migration
  {
    const f = fixture();
    try {
      const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-state-1' });
      f.db.prepare("UPDATE instance_migration SET state='prepared' WHERE id=?").run(MID);
      assert.throws(() => prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock.ownerToken, attemptId })), (e) => e.code === 'START_ATTEMPT_MIGRATION_NOT_SWITCHED');
    } finally { cleanup(f); }
  }
  // txn not committed
  {
    const f = fixture();
    try {
      const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-state-2' });
      f.db.prepare("UPDATE instance_migration_txn SET phase='trial_attested' WHERE migration_id=?").run(MID);
      assert.throws(() => prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock.ownerToken, attemptId })), (e) => e.code === 'START_ATTEMPT_TXN_NOT_COMMITTED');
    } finally { cleanup(f); }
  }
  // instance not stopped
  {
    const f = fixture();
    try {
      const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-state-3' });
      f.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(f.instance.id);
      assert.throws(() => prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock.ownerToken, attemptId })), (e) => e.code === 'START_ATTEMPT_INSTANCE_NOT_STOPPED');
    } finally { cleanup(f); }
  }
  // process row present
  {
    const f = fixture();
    try {
      const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'op-state-4' });
      const now = Date.now();
      f.db.prepare("INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,?,?,?,?)").run(f.instance.id, 4242, 'x', '/bin/true', now);
      assert.throws(() => prepareStartAttempt(prepArgs(f, { locks: f.locks, lockToken: lock.ownerToken, attemptId })), (e) => e.code === 'START_ATTEMPT_PROCESS_PRESENT');
    } finally { cleanup(f); }
  }
});

for (const [name, mutate, code] of [
  ['running instance', f => f.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(f.instance.id), 'INSTANCE_NOT_STOPPED'],
  ['process row', f => f.db.prepare("INSERT INTO instance_process(instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,42,'token','/bin/java',1)").run(f.instance.id), 'PROCESS_PRESENT'],
  ['migration state', f => f.db.prepare("UPDATE instance_migration SET state='prepared' WHERE id=?").run(MID), 'MIGRATION_NOT_SWITCHED'],
  ['transaction phase', f => f.db.prepare("UPDATE instance_migration_txn SET phase='trial_attested' WHERE migration_id=?").run(MID), 'TXN_NOT_COMMITTED'],
  ['missing evidence', f => {
    // Simulate damaged persisted evidence in this isolated fixture.
    f.db.exec('DROP TRIGGER trg_first_launch_config_evidence_no_delete');
    f.db.prepare('DELETE FROM instance_migration_first_launch_config_evidence WHERE migration_id=?').run(MID);
  }, 'CONFIG_EVIDENCE_REQUIRED'],
]) {
  test(`claim rejects intervening change: ${name}`, async () => {
    const f = fixture();
    try {
      const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'current' });
      const args = claimArgs(f, { locks: f.locks, lockToken: lock.ownerToken });
      prepareStartAttempt(args);
      mutate(f);
      assert.throws(() => claimStartAttempt(args), { code: 'START_ATTEMPT_' + code });
      assert.deepEqual({ ...f.db.prepare('SELECT state,claimed_at_ms FROM instance_start_attempt WHERE id=?').get(attemptId) },
        { state: 'prepared', claimed_at_ms: null });
    } finally { cleanup(f); }
  });
}

const runId = 'run-fixture';
const startToken = 'runtime-child-token';
const stoppedPid = () => {
  const result = spawnSync(process.execPath, ['-e', '']);
  assert.equal(result.status, 0);
  return result.pid;
};
const history = f => f.db.prepare('SELECT state,pid,ready,stable FROM instance_generation_launch WHERE run_id=?').get(runId);
const processRow = f => f.db.prepare('SELECT pid,start_token FROM instance_process WHERE instance_id=?').get(f.instance.id);

async function launchFixture(t) {
  const f = fixture();
  t.after(() => cleanup(f));
  const lock = await f.locks.acquire(f.instance.id, { purpose: 'start', operationId: 'runtime-start' });
  f.lockToken = lock.ownerToken;
  reserveFirstGenerationLaunch(prepArgs(f, { locks: f.locks, lockToken: f.lockToken, attemptId }), runId);
  f.setOwner = (pid) => {
    f.db.prepare('UPDATE instance_generation_launch SET owner_pid=? WHERE run_id=?').run(pid, runId);
    f.db.prepare('INSERT OR REPLACE INTO instance_lock(instance_id,owner_pid,acquired_at_ms) VALUES (?,?,1)').run(f.instance.id, pid);
  };
  f.setOwner(process.pid);
  return f;
}

function recordFixtureChild(f, pid) {
  beginGenerationSpawn(f.db, runId);
  recordGenerationSpawn(f.db, runId, { pid, startToken }, () => {
    f.db.prepare(`INSERT INTO instance_process(instance_id,pid,start_token,bound_java_path,started_at_ms,proc_start_text)
      VALUES (?,?,?,'/fixture/java',1,'child-start')`).run(f.instance.id, pid, startToken);
    f.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(f.instance.id);
  });
}

test('known spawn failure keeps the once-ever claim and returns to first-launch verification', async (t) => {
  const f = await launchFixture(t);
  beginGenerationSpawn(f.db, runId);
  cancelGenerationSpawn(f.db, f.instance.id, runId);
  assert.equal(history(f).state, 'retryable');
  assert.equal(f.db.prepare('SELECT state FROM instance_start_attempt WHERE id=?').get(attemptId).state, 'claimed');
  assert.equal(f.db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=?').get(f.instance.id), undefined);
});

test('recover reserved run when the original manager is gone and spawn was never armed', async (t) => {
  const f = await launchFixture(t);
  f.setOwner(stoppedPid());
  recoverGenerationLaunch({ ...f, instanceId: f.instance.id });
  assert.equal(history(f).state, 'retryable');
  assert.equal(processRow(f), undefined);
  assert.equal(f.db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=?').get(f.instance.id), undefined);
});

test('recover recorded, ready, dead child and dead owner under a start lease', async (t) => {
  const f = await launchFixture(t);
  const pid = stoppedPid();
  recordFixtureChild(f, pid);
  markGenerationReady(f.db, runId, pid, 'wrong-token');
  assert.equal(history(f).ready, 0);
  markGenerationReady(f.db, runId, pid, startToken);
  f.setOwner(stoppedPid());
  recoverGenerationLaunch({ ...f, instanceId: f.instance.id });
  assert.equal(history(f).state, 'restartable');
  assert.equal(processRow(f), undefined);
  assert.equal(f.db.prepare('SELECT state FROM instance WHERE id=?').get(f.instance.id).state, 'crashed');
});

for (const scenario of ['spawn not recorded', 'live or reused PID', 'different token', 'readiness missing']) {
  test(`recovery refuses ${scenario} and preserves evidence`, async (t) => {
    const f = await launchFixture(t);
    const pid = scenario === 'live or reused PID' ? process.pid : stoppedPid();
    if (scenario === 'spawn not recorded') {
      beginGenerationSpawn(f.db, runId);
    } else {
      recordFixtureChild(f, pid);
      if (scenario !== 'readiness missing') markGenerationReady(f.db, runId, pid, startToken);
      if (scenario === 'different token') f.db.prepare("UPDATE instance_process SET start_token='different'").run();
    }
    f.setOwner(stoppedPid());
    const before = [history(f), processRow(f)];
    assert.throws(() => recoverGenerationLaunch({ ...f, instanceId: f.instance.id }),
      (error) => error.details?.reason === 'process_ownership');
    assert.deepEqual([history(f), processRow(f)], before);
  });
}

for (const ready of [true, false]) {
  test(`recorded child exit with readiness=${ready} states whether restart is safe`, async (t) => {
    const f = await launchFixture(t);
    const pid = stoppedPid();
    recordFixtureChild(f, pid);
    if (ready) markGenerationReady(f.db, runId, pid, startToken);
    const state = () => f.db.prepare("UPDATE instance SET state='stopped' WHERE id=?").run(f.instance.id);
    assert.throws(() => recordGenerationExit(f.db, f.instance.id, { runId, pid, startToken: 'wrong' }, state),
      (error) => error.details?.reason === 'exit_identity');
    assert.ok(processRow(f));
    recordGenerationExit(f.db, f.instance.id, { runId, pid, startToken }, state);
    assert.equal(history(f).state, ready ? 'restartable' : 'uncertain');
    assert.equal(processRow(f), undefined);
  });
}
