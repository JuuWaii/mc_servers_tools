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
import { MigrationPublicationReconciler } from '../runtime/migration-publication-reconcile.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function seed(name, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r23-rec-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name, mcVersion: '1.21.4', core: 'paper', port });
  const root = instance.isolation.rootDir;
  const locks = new InstanceLocks({ db, bootId: `rec-${port}` });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: `op-rec-${port}` });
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
  const attId = `eval-rec-${port}`;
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
    candidateSha, old.receiptId, `op-rec-${port}`, attId, 'rt21', '{"id":"rt21"}', now, now,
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
  return { dir, db, instance, instanceService, receipts, locks, lockToken: lock.ownerToken, old, mid, root, candidateDir, candidateBytes, candidateSha, oldBytes };
}

function executor(s) { return new MigrationPublicationExecutor({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir }); }
function reconciler(s, faultAfter = null) { return new MigrationPublicationReconciler({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, faultAfter }); }

test('classify precommit intent-only and promoted pre-rename without writes', async () => {
  const s = await seed('rec-intent', 37001);
  try {
    await assert.rejects(() => new MigrationPublicationExecutor({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, faultAfter: 'after_intent' }).execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
    let r = await reconciler(s).reconcile({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(r.status, 'noop_old_intact');
    assert.equal(r.classification, 'precommit_intent_only');
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'backup_ready');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  const t = await seed('rec-promoted', 37002);
  try {
    await assert.rejects(() => new MigrationPublicationExecutor({ db: t.db, instances: t.instanceService.instances, receipts: t.receipts, locks: t.locks, dataDir: t.dir, faultAfter: 'after_precommit' }).execute({ migrationId: t.mid, lockToken: t.lockToken }), (e) => e.code === 'TEST_FAULT');
    const r = await reconciler(t).reconcile({ migrationId: t.mid, lockToken: t.lockToken });
    assert.equal(r.status, 'noop_old_intact');
    assert.equal(r.classification, 'promoted_pre_rename');
    assert.deepEqual(fs.readFileSync(path.join(t.root, 'server', 'server.jar')), t.oldBytes);
    assert.equal(t.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(t.mid).phase, 'promoted');
  } finally { t.db.close(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('promoted post-rename is narrowly recovered to verified old live; DB/backup/intent preserved', async () => {
  const s = await seed('rec-restore', 37003);
  try {
    await assert.rejects(() => new MigrationPublicationExecutor({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, faultAfter: 'after_precommit' }).execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
    const live = path.join(s.root, 'server', 'server.jar');
    const candidate = path.join(s.candidateDir, 'server', 'server.jar');
    fs.renameSync(candidate, live); // simulate crash after rename before DB commit
    const r = await reconciler(s).reconcile({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(r.status, 'recovered_old');
    assert.equal(r.classification, 'promoted_post_rename');
    assert.deepEqual(fs.readFileSync(live), s.oldBytes);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'prepared');
    assert.equal(fs.existsSync(path.join(s.dir, 'migration-backup', s.mid, 'server', 'server.jar')), true);
    assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), true);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('postcommit states never rollback; divergence is blocked and preserved; fsync failure leaves evidence', async () => {
  const s = await seed('rec-committed', 37004);
  try {
    await executor(s).execute({ migrationId: s.mid, lockToken: s.lockToken });
    const r = await reconciler(s).reconcile({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(r.status, 'postcommit_consistent');
    assert.equal(r.classification, 'committed_live_new');
    const live = path.join(s.root, 'server', 'server.jar');
    fs.chmodSync(live, 0o644);
    fs.writeFileSync(live, s.oldBytes);
    const d = await reconciler(s).reconcile({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(d.status, 'blocked');
    assert.equal(d.classification, 'postcommit_divergent');
    assert.deepEqual(fs.readFileSync(live), s.oldBytes, 'postcommit divergence preserved, no rollback');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }

  const t = await seed('rec-fsync', 37005);
  try {
    await assert.rejects(() => new MigrationPublicationExecutor({ db: t.db, instances: t.instanceService.instances, receipts: t.receipts, locks: t.locks, dataDir: t.dir, faultAfter: 'after_precommit' }).execute({ migrationId: t.mid, lockToken: t.lockToken }), (e) => e.code === 'TEST_FAULT');
    const live = path.join(t.root, 'server', 'server.jar');
    fs.renameSync(path.join(t.candidateDir, 'server', 'server.jar'), live);
    const r = await reconciler(t, 'fsync_temp').reconcile({ migrationId: t.mid, lockToken: t.lockToken });
    assert.equal(r.status, 'blocked');
    assert.equal(r.classification, 'promoted_post_rename_restore_failed');
    assert.equal(sha(fs.readFileSync(live)), t.candidateSha, 'live new remains, no unsafe rename');
    const orphans = fs.readdirSync(path.join(t.root, 'server')).filter((n) => n.startsWith('.reconcile-restore-'));
    assert.equal(orphans.length, 1, 'restore temp orphan retained as evidence');
  } finally { t.db.close(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('two instances: reconciliation of A leaves B files and DB digest unchanged', async () => {
  const a = await seed('rec-a', 37006);
  const b = await seed('rec-b', 37007);
  try {
    const bLive = fs.readFileSync(path.join(b.root, 'server', 'server.jar'));
    const bTxn = { ...b.db.prepare('SELECT phase, backup_manifest_json FROM instance_migration_txn WHERE migration_id=?').get(b.mid) };
    await assert.rejects(() => new MigrationPublicationExecutor({ db: a.db, instances: a.instanceService.instances, receipts: a.receipts, locks: a.locks, dataDir: a.dir, faultAfter: 'after_precommit' }).execute({ migrationId: a.mid, lockToken: a.lockToken }), (e) => e.code === 'TEST_FAULT');
    fs.renameSync(path.join(a.candidateDir, 'server', 'server.jar'), path.join(a.root, 'server', 'server.jar'));
    const r = await reconciler(a).reconcile({ migrationId: a.mid, lockToken: a.lockToken });
    assert.equal(r.status, 'recovered_old');
    assert.deepEqual(fs.readFileSync(path.join(b.root, 'server', 'server.jar')), bLive);
    assert.deepEqual({ ...b.db.prepare('SELECT phase, backup_manifest_json FROM instance_migration_txn WHERE migration_id=?').get(b.mid) }, bTxn);
  } finally { a.db.close(); b.db.close(); fs.rmSync(a.dir, { recursive: true, force: true }); fs.rmSync(b.dir, { recursive: true, force: true }); }
});

test('invalid/unbound intent is blocked and never used for promotion recovery', async () => {
  const s = await seed('rec-intent-invalid', 37008);
  try {
    await assert.rejects(() => new MigrationPublicationExecutor({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, faultAfter: 'after_precommit' }).execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
    const intentPath = path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`);
    const original = JSON.parse(fs.readFileSync(intentPath, 'utf8'));
    fs.chmodSync(intentPath, 0o644);
    fs.writeFileSync(intentPath, JSON.stringify({ ...original, instanceId: 'foreign-instance' }, null, 2));
    const live = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
    const r = await reconciler(s).reconcile({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(r.status, 'blocked');
    assert.equal(['promoted_intent_invalid', 'promoted_without_intent'].includes(r.classification), true, r.classification);
    assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), live);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('mutated active journal nonce blocks restore and preserves candidate live (no unsafe write)', async () => {
  const s = await seed('rec-active-mutated', 37009);
  try {
    await assert.rejects(() => new MigrationPublicationExecutor({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, faultAfter: 'after_precommit' }).execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
    const live = path.join(s.root, 'server', 'server.jar');
    fs.renameSync(path.join(s.candidateDir, 'server', 'server.jar'), live);
    s.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run('99999999-9999-4999-8999-999999999999', s.mid);
    const r = await reconciler(s).reconcile({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(r.status, 'blocked');
    assert.equal(['promoted_intent_invalid', 'promoted_post_rename_gate_failed'].includes(r.classification), true, r.classification);
    assert.equal(sha(fs.readFileSync(live)), s.candidateSha, 'candidate live must remain untouched');
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});
