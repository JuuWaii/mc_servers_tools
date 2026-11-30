import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { MigrationBackupPrepare } from '../runtime/migration-backup-prepare.js';
import { MigrationPublicationExecutor } from '../runtime/migration-publication-executor.js';
import { MigrationKnownOldTransition, KNOWN_OLD_CONFIRMATION } from '../runtime/migration-known-old-transition.js';
import { buildMigrationPublicationStatus } from '../runtime/migration-publication-status.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function seed(name, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r25-known-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name, mcVersion: '1.21.4', core: 'paper', port });
  const root = instance.isolation.rootDir;
  const locks = new InstanceLocks({ db, bootId: `known-${port}` });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: `op-known-${port}` });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const oldBytes = Buffer.from(`old-${name}`);
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server', 'server.jar'), oldBytes);
  const old = receipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha(oldBytes), artifactSize: oldBytes.length,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  const mid = `01a00000-0000-7000-8000-${String(port).padStart(12, '0')}`;
  const attId = `eval-known-${port}`;
  const candidateBytes = Buffer.from(`candidate-${name}`);
  const candidateDir = path.join(dir, 'migration-staging', mid);
  fs.mkdirSync(path.join(candidateDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(candidateDir, 'server', 'server.jar'), candidateBytes);
  const candidateSha = sha(candidateBytes);
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', candidateDir, null, null, now, now,
  );
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     artifact_source_url, candidate_jar_sha256, old_receipt_id, operation_id, trial_attestation_id, java_runtime_id,
     java_snapshot_json, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'trial_attested', 'paper', 'paper', '1.21.5', candidateSha, candidateBytes.length,
    'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
    candidateSha, old.receiptId, `op-known-${port}`, attId, 'rt21', '{"id":"rt21"}', now, now,
  );
  db.prepare(`INSERT INTO instance_migration_trial_attestation
    (id, migration_id, artifact_sha256, candidate_jar_sha256, runtime_id, runtime_snapshot_json,
     port, loopback, ready_kind, evidence_sha256, attested_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    attId, mid, candidateSha, candidateSha, 'rt21', '{"id":"rt21"}', 40000, 1, 'mc-ready', sha('ev'), now - 1000,
  );
  const evidence = {
    evidenceId: attId, migrationId: mid, instanceId: instance.id,
    observedAtMs: now - 1000, candidateSha256: candidateSha, candidateSize: candidateBytes.length,
    oldReceiptId: old.receiptId, oldJarSha256: sha(oldBytes), oldJarSize: oldBytes.length,
  };
  const prep = new MigrationBackupPrepare({ db, instances, receipts, locks, dataDir: dir, resolveTrialEvidence: async () => evidence });
  await prep.prepare({ migrationId: mid, lockToken: lock.ownerToken });

  // Simulate executor crash after precommit, then known-old restoration:
  // txn promoted; candidate renamed to live then old backup restored; candidate absent.
  const executor = new MigrationPublicationExecutor({ db, instances, receipts, locks, dataDir: dir, faultAfter: 'after_precommit' });
  await assert.rejects(() => executor.execute({ migrationId: mid, lockToken: lock.ownerToken }), (e) => e.code === 'TEST_FAULT');
  const liveJar = path.join(root, 'server', 'server.jar');
  const candidateJar = path.join(candidateDir, 'server', 'server.jar');
  const backupJar = path.join(dir, 'migration-backup', mid, 'server', 'server.jar');
  fs.renameSync(candidateJar, liveJar);
  fs.copyFileSync(backupJar, liveJar);
  fs.chmodSync(liveJar, 0o644);
  assert.equal(sha(fs.readFileSync(liveJar)), sha(oldBytes));
  assert.equal(fs.existsSync(candidateJar), false);
  return { dir, db, instance, instanceService, receipts, locks, lockHandle: lock, lockToken: lock.ownerToken, old, mid, root, oldBytes, transition: new MigrationKnownOldTransition({ db, instances, receipts, locks, dataDir: dir }) };
}

test('inspect proof then explicit confirmation closes known-old promoted state to rolled_back; no receipt/live writes', async () => {
  const s = await seed('known-a', 37101);
  try {
    const beforeReceipt = s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=? ORDER BY created_at_ms').all(s.instance.id);
    const beforeLive = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
    const proof = await s.transition.inspectKnownOld({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(proof.migrationId, s.mid);
    assert.match(proof.digest, /^sha256:[0-9a-f]{64}$/);
    assert.throws(() => s.transition.commitRolledBack({ migrationId: s.mid, lockToken: s.lockToken, confirmation: 'no', proof }), (e) => e.details?.code === 'KNOWN_OLD_CONFIRMATION_REQUIRED');
    const out = s.transition.commitRolledBack({ migrationId: s.mid, lockToken: s.lockToken, confirmation: KNOWN_OLD_CONFIRMATION, proof });
    assert.equal(out.status, 'rolled_back');
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'rolled_back');
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'rolled_back');
    assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), beforeLive, 'live old unchanged');
    assert.deepEqual(s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=? ORDER BY created_at_ms').all(s.instance.id), beforeReceipt, 'receipt unchanged');
    const status = buildMigrationPublicationStatus({ db: s.db, receipts: s.receipts, instanceId: s.instance.id, migrationId: s.mid });
    assert.equal(status.status, 'rolled_back');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('stale proof, changed nonce/live, wrong lock are rejected; no rolled_back state', async () => {
  {
    let clock = Date.now();
    const s = await seed('known-stale', 37102);
    try {
      const transition = new MigrationKnownOldTransition({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, now: () => clock });
      const proof = await transition.inspectKnownOld({ migrationId: s.mid, lockToken: s.lockToken });
      clock += 6 * 60_000;
      assert.throws(() => transition.commitRolledBack({ migrationId: s.mid, lockToken: s.lockToken, confirmation: KNOWN_OLD_CONFIRMATION, proof }), (e) => e.details?.code === 'KNOWN_OLD_PROOF_STALE');
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('known-nonce', 37103);
    try {
      const proof = await s.transition.inspectKnownOld({ migrationId: s.mid, lockToken: s.lockToken });
      s.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run('99999999-9999-4999-8999-999999999999', s.mid);
      assert.throws(() => s.transition.commitRolledBack({ migrationId: s.mid, lockToken: s.lockToken, confirmation: KNOWN_OLD_CONFIRMATION, proof }), (e) => e.details?.code === 'KNOWN_OLD_STATE_NOT_PROVABLE' || e.details?.code === 'KNOWN_OLD_DB_CHANGED');
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('known-live', 37104);
    try {
      const proof = await s.transition.inspectKnownOld({ migrationId: s.mid, lockToken: s.lockToken });
      assert.throws(() => s.transition.commitRolledBack({ migrationId: s.mid, lockToken: 'wrong-token', confirmation: KNOWN_OLD_CONFIRMATION, proof }), (e) => e.details?.code === 'KNOWN_OLD_LOCK_MISMATCH' || e.details?.code === 'KNOWN_OLD_PROOF_LOCK_MISMATCH');
      const live = path.join(s.root, 'server', 'server.jar');
      fs.chmodSync(live, 0o644);
      fs.writeFileSync(live, 'changed');
      assert.throws(() => s.transition.commitRolledBack({ migrationId: s.mid, lockToken: s.lockToken, confirmation: KNOWN_OLD_CONFIRMATION, proof }));
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('two-instance isolation: committing A rolled_back leaves B known-old state unchanged', async () => {
  const a = await seed('known-a2', 37105);
  const b = await seed('known-b2', 37106);
  try {
    const proofB = await b.transition.inspectKnownOld({ migrationId: b.mid, lockToken: b.lockToken });
    const proofA = await a.transition.inspectKnownOld({ migrationId: a.mid, lockToken: a.lockToken });
    a.transition.commitRolledBack({ migrationId: a.mid, lockToken: a.lockToken, confirmation: KNOWN_OLD_CONFIRMATION, proof: proofA });
    assert.equal(b.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(b.mid).phase, 'promoted');
    assert.equal(b.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(b.mid).state, 'prepared');
    assert.equal(sha(fs.readFileSync(path.join(b.root, 'server', 'server.jar'))), sha(b.oldBytes));
    void proofB;
  } finally {
    a.db.close(); b.db.close(); fs.rmSync(a.dir, { recursive: true, force: true }); fs.rmSync(b.dir, { recursive: true, force: true });
  }
});


test('forged proof, manifest drift, and reacquired token are rejected without writes', async () => {
  {
    const s = await seed('known-forged', 37107);
    try {
      const proof = await s.transition.inspectKnownOld({ migrationId: s.mid, lockToken: s.lockToken });
      const forged = JSON.parse(JSON.stringify(proof));
      assert.throws(() => s.transition.commitRolledBack({ migrationId: s.mid, lockToken: s.lockToken, confirmation: KNOWN_OLD_CONFIRMATION, proof: forged }), (e) => e.details?.code === 'KNOWN_OLD_PROOF_UNTRUSTED');
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
      assert.equal(sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar'))), sha(s.oldBytes));
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('known-manifest-drift', 37108);
    try {
      const proof = await s.transition.inspectKnownOld({ migrationId: s.mid, lockToken: s.lockToken });
      const manifestPath = path.join(s.dir, 'migration-backup', s.mid, 'manifest.json');
      fs.chmodSync(manifestPath, 0o644);
      fs.appendFileSync(manifestPath, ' ');
      assert.throws(() => s.transition.commitRolledBack({ migrationId: s.mid, lockToken: s.lockToken, confirmation: KNOWN_OLD_CONFIRMATION, proof }), (e) => ['KNOWN_OLD_MANIFEST_DRIFT', 'KNOWN_OLD_PROOF_DRIFT', 'KNOWN_OLD_INTENT_UNSAFE'].includes(e.details?.code));
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
      assert.equal(sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar'))), sha(s.oldBytes));
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('known-reacquire', 37109);
    try {
      const oldProof = await s.transition.inspectKnownOld({ migrationId: s.mid, lockToken: s.lockToken });
      await s.lockHandle.release();
      const newLock = await s.locks.acquire(s.instance.id, { purpose: 'core-write', operationId: 'op-known-reacquired' });
      assert.throws(() => s.transition.commitRolledBack({ migrationId: s.mid, lockToken: newLock.ownerToken, confirmation: KNOWN_OLD_CONFIRMATION, proof: oldProof }), (e) => e.details?.code === 'KNOWN_OLD_PROOF_LOCK_MISMATCH');
      const freshProof = await s.transition.inspectKnownOld({ migrationId: s.mid, lockToken: newLock.ownerToken });
      const out = s.transition.commitRolledBack({ migrationId: s.mid, lockToken: newLock.ownerToken, confirmation: KNOWN_OLD_CONFIRMATION, proof: freshProof });
      assert.equal(out.status, 'rolled_back');
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'rolled_back');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});
