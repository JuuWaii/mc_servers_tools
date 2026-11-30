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
import { MigrationBackupVerifier } from '../runtime/migration-backup-verifier.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r64-verify-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'verify', mcVersion: '1.21.4', core: 'paper', port: 36701 });
  const root = instance.isolation.rootDir;
  const locks = new InstanceLocks({ db, bootId: 'verify-boot' });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-verify' });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const oldBytes = Buffer.from('old-jar-verify');
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server', 'server.jar'), oldBytes);
  fs.writeFileSync(path.join(root, '.mc-core.json'), '{"display":true}\n');
  const old = receipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha(oldBytes), artifactSize: oldBytes.length,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  const mid = '01a00000-0000-7000-8000-00000000a064';
  const attId = 'eval-verifier-1';
  const candidateBytes = Buffer.from('candidate-verify');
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
     candidate_jar_sha256, old_receipt_id, operation_id, trial_attestation_id, java_runtime_id,
     created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'trial_attested', 'paper', 'paper', '1.21.5', candidateSha, candidateBytes.length,
    candidateSha, old.receiptId, 'op-verify', attId, 'rt21', now, now,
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
  const verifier = new MigrationBackupVerifier({ db, instances, receipts, locks, dataDir: dir });
  return { dir, db, instance, root, instanceService, receipts, locks, lockToken: lock.ownerToken, old, mid, candidateDir, candidateSha, oldBytes, verifier, now };
}

test('verifier returns an opaque fresh verification; JSON/plain objects are not trusted', async () => {
  const s = await seed();
  try {
    const dbBefore = s.db.prepare('SELECT phase,backup_manifest_json FROM instance_migration_txn WHERE migration_id=?').get(s.mid);
    const verified = await s.verifier.verify({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(verified.status, 'verified');
    assert.equal(s.verifier.isTrusted(verified), true);
    assert.equal(s.verifier.isFresh(verified), true);
    assert.match(verified.digest, /^sha256:[0-9a-f]{64}$/);
    const json = JSON.stringify(verified);
    assert.equal(json.includes(s.dir), false);
    assert.equal(json.includes(s.lockToken), false);
    assert.equal(s.verifier.isTrusted({ status: 'verified', migrationId: s.mid }), false);
    assert.equal(s.verifier.isTrusted(JSON.parse(JSON.stringify(verified))), false);
    assert.throws(() => s.verifier.assertFresh({ status: 'verified' }), (e) => e.details?.code === 'BACKUP_VERIFICATION_UNTRUSTED');
    assert.deepEqual(s.db.prepare('SELECT phase,backup_manifest_json FROM instance_migration_txn WHERE migration_id=?').get(s.mid), dbBefore);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('verification is stale after explicit policy window', async () => {
  const s = await seed();
  try {
    const verified = await s.verifier.verify({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(s.verifier.isFresh(verified, { now: verified.verifiedAtMs + 5 * 60_000 }), true);
    assert.equal(s.verifier.isFresh(verified, { now: verified.verifiedAtMs + 5 * 60_000 + 1 }), false);
    assert.throws(() => s.verifier.assertFresh(verified, { now: verified.verifiedAtMs + 5 * 60_000 + 1, migrationId: s.mid }), (e) => e.details?.code === 'BACKUP_VERIFICATION_STALE');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('tampered backup/live/candidate/manifest/path are rejected with safe reasons and no writes', async () => {
  const mutations = [
    [(s) => { const f=path.join(s.dir,'migration-backup',s.mid,'server','server.jar'); fs.chmodSync(f,0o644); fs.appendFileSync(f,'x'); }, 'BACKUP_JAR_MISMATCH'],
    [(s) => { const f=path.join(s.dir,'migration-backup',s.mid,'display','.mc-core.json'); fs.chmodSync(f,0o644); fs.appendFileSync(f,'x'); }, 'BACKUP_DISPLAY_MISMATCH'],
    [(s) => fs.appendFileSync(path.join(s.dir, 'migration-staging', s.mid, 'server', 'server.jar'), 'x'), 'CANDIDATE_MISMATCH'],
    [(s) => fs.appendFileSync(path.join(s.root, 'server', 'server.jar'), 'x'), 'LIVE_JAR_MISMATCH'],
    [(s) => s.db.prepare('UPDATE instance_core_receipt SET artifact_sha256=? WHERE id=?').run('a'.repeat(64), s.old.receiptId), 'LIVE_RECEIPT_MISMATCH'],
  ];
  for (const [mutate, code] of mutations) {
    const s = await seed();
    try {
      mutate(s);
      const before = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
      const beforeDb = s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid);
      await assert.rejects(() => s.verifier.verify({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === code, code);
      assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), before);
      assert.deepEqual(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid), beforeDb);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('backupRoot symlink is reported as unsafe path separately; no outside reads/writes', async () => {
  const s = await seed();
  try {
    const realRoot = path.join(s.dir, 'migration-backup');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-verify-outside-'));
    fs.renameSync(realRoot, path.join(outside, 'migration-backup'));
    fs.symlinkSync(path.join(outside, 'migration-backup'), realRoot);
    await assert.rejects(() => s.verifier.verify({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'BACKUP_PATH_UNSAFE');
    fs.rmSync(outside, { recursive: true, force: true });
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('verifier identity is per-instance; freshness alone is not authority; state/display ancestor fail closed', async () => {
  const s = await seed();
  try {
    const verified = await s.verifier.verify({ migrationId: s.mid, lockToken: s.lockToken });
    const other = new MigrationBackupVerifier({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir });
    assert.equal(other.isTrusted(verified), false, 'another verifier must not accept this object');
    await assert.rejects(async () => other.assertFresh(verified, { lockToken: s.lockToken }), (e) => e.details?.code === 'BACKUP_VERIFICATION_UNTRUSTED');
    assert.throws(() => s.verifier.assertFresh(verified), (e) => e.details?.code === 'BACKUP_VERIFICATION_MIGRATION_MISMATCH');
    assert.throws(() => s.verifier.assertFresh(verified, { migrationId: '01a00000-0000-7000-8000-00000000ffff', lockToken: s.lockToken }), (e) => e.details?.code === 'BACKUP_VERIFICATION_MIGRATION_MISMATCH');
    assert.throws(() => s.verifier.assertFresh(verified, { migrationId: s.mid, lockToken: 'wrong-token' }), (e) => e.details?.code === 'BACKUP_VERIFICATION_LOCK_REQUIRED' || e.code === 'LOCK_NOT_OWNED');
    assert.equal(s.verifier.assertFresh(verified, { migrationId: s.mid, lockToken: s.lockToken }), verified);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }

  {
    const s2 = await seed();
    try {
      s2.db.prepare('UPDATE instance_migration SET state=? WHERE id=?').run('switched', s2.mid);
      await assert.rejects(() => s2.verifier.verify({ migrationId: s2.mid, lockToken: s2.lockToken }), (e) => e.details?.code === 'MIGRATION_NOT_PREPARED');
    } finally { s2.db.close(); fs.rmSync(s2.dir, { recursive: true, force: true }); }
  }
  {
    const s3 = await seed();
    try {
      const display = path.join(s3.dir, 'migration-backup', s3.mid, 'display');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-display-outside-'));
      fs.renameSync(display, path.join(outside, 'display'));
      fs.symlinkSync(path.join(outside, 'display'), display);
      await assert.rejects(() => s3.verifier.verify({ migrationId: s3.mid, lockToken: s3.lockToken }), (e) => e.details?.code === 'BACKUP_DISPLAY_MISMATCH');
      fs.rmSync(outside, { recursive: true, force: true });
    } finally { s3.db.close(); fs.rmSync(s3.dir, { recursive: true, force: true }); }
  }
});
