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

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function seed({ observer = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r63-backup-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'backup', mcVersion: '1.21.4', core: 'paper', port: 36601 });
  const root = instance.isolation.rootDir;
  const locks = new InstanceLocks({ db, bootId: 'backup-boot' });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-backup' });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const oldBytes = Buffer.from('old-live-jar');
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server', 'server.jar'), oldBytes);
  const old = receipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha(oldBytes), artifactSize: oldBytes.length,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  const mid = '01a00000-0000-7000-8000-00000000f001';
  const attId = 'evidence-backup-1';
  const candidateBytes = Buffer.from('candidate-jar');
  const candidateDir = path.join(dir, 'migration-staging', mid);
  fs.mkdirSync(path.join(candidateDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(candidateDir, 'server', 'server.jar'), candidateBytes);
  const now = Date.now();
  const candidateSha = sha(candidateBytes);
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
    candidateSha, old.receiptId, 'op-backup', attId, 'rt21', now, now,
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
  const service = new MigrationBackupPrepare({
    db, instances, receipts, locks, dataDir: dir,
    resolveTrialEvidence: observer ? async (id) => (id === attId ? evidence : null) : null,
  });
  return { dir, db, instance, root, instanceService, receipts, locks, lockToken: lock.ownerToken, old, mid, attId, candidateDir, candidateBytes, candidateSha, oldBytes, evidence, service };
}

test('backup prepare stages old JAR/manifest under owned backup, DB intent only, no live writes', async () => {
  const s = await seed();
  try {
    const beforeLive = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
    const displayBytes = Buffer.from('{"display":true}\n');
    fs.writeFileSync(path.join(s.root, '.mc-core.json'), displayBytes);
    const beforeReceipt = s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=?').all(s.instance.id);
    const out = await s.service.prepare({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(out.status, 'backup_ready');
    assert.equal(out.oldJarSha256, sha(s.oldBytes));
    assert.equal(out.oldReceiptId, s.old.receiptId);
    assert.equal(Object.values(out).some((v) => typeof v === 'string' && path.isAbsolute(v)), false);
    const backupDir = path.join(s.dir, 'migration-backup', s.mid);
    assert.deepEqual(fs.readdirSync(backupDir).sort(), ['display', 'manifest.json', 'owner.json', 'server']);
    assert.equal(sha(fs.readFileSync(path.join(backupDir, 'server', 'server.jar'))), sha(s.oldBytes));
    assert.deepEqual(fs.readFileSync(path.join(backupDir, 'display', '.mc-core.json')), displayBytes);
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.oldJarSha256, sha(s.oldBytes));
    assert.equal(manifest.oldReceiptId, s.old.receiptId);
    assert.equal(manifest.displayMetaSha256, sha(displayBytes));
    assert.equal(s.db.prepare('SELECT phase,backup_dir FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'backup_ready');
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'prepared');
    assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), beforeLive, 'live JAR untouched');
    assert.deepEqual(s.db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=?').all(s.instance.id), beforeReceipt);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('no observer / bad lock / stale attestation / mismatched jars are rejected without live changes', async () => {
  {
    const s = await seed({ observer: false });
    try {
      await assert.rejects(() => s.service.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'BACKUP_OBSERVER_UNAVAILABLE');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  const cases = [
    [(s) => s.db.prepare('UPDATE instance_migration_txn SET phase=? WHERE migration_id=?').run('candidate_ready', s.mid), 'MIGRATION_NOT_TRIAL_ATTESTED'],
    [(s) => s.db.prepare('UPDATE instance_migration_txn SET candidate_jar_sha256=? WHERE migration_id=?').run('a'.repeat(64), s.mid), 'CANDIDATE_JAR_MISMATCH'],
    [(s) => fs.writeFileSync(path.join(s.root, 'server', 'server.jar'), 'changed-live'), 'OLD_JAR_MISMATCH'],
    [(s) => s.db.prepare('UPDATE instance_migration_trial_attestation SET attested_at_ms=1 WHERE id=?').run(s.attId), 'TRIAL_EVIDENCE_STALE'],
  ];
  for (const [mutate, code] of cases) {
    const s = await seed();
    try {
      mutate(s);
      await assert.rejects(() => s.service.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === code, code);
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase !== 'backup_ready', true);
      assert.equal(fs.existsSync(path.join(s.dir, 'migration-backup', s.mid)), false, 'no partial owned backup');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('injected failures clean only owned backup and preserve live/receipt/journal', async () => {
  for (const fault of ['candidate_verified', 'old_jar_verified', 'backup_copied', 'manifest_written', 'db_intent_written']) {
    const s = await seed();
    try {
      const svc = new MigrationBackupPrepare({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, resolveTrialEvidence: async () => s.evidence, faultAfter: fault });
      const before = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
      await assert.rejects(() => svc.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
      assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), before);
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'trial_attested');
      assert.equal(fs.existsSync(path.join(s.dir, 'migration-backup', s.mid)), false, `${fault} must clean owned backup`);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('EEXIST preexisting backup is never removed', async () => {
  const s = await seed();
  try {
    const pre = path.join(s.dir, 'migration-backup', s.mid);
    fs.mkdirSync(path.join(pre, 'server'), { recursive: true });
    fs.writeFileSync(path.join(pre, 'owner.json'), JSON.stringify({ owner: 'migration-backup-prepare/1', backupId: s.mid }), { mode: 0o600 });
    fs.writeFileSync(path.join(pre, 'server', 'keep.txt'), 'preexisting');
    await assert.rejects(() => s.service.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'BACKUP_EXISTS');
    assert.equal(fs.existsSync(path.join(pre, 'server', 'keep.txt')), true);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('ancestor server symlink rejected; no backup written', async () => {
  const s = await seed();
  try {
    const candidateServer = path.join(s.candidateDir, 'server');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-backup-outside-'));
    fs.renameSync(candidateServer, path.join(outside, 'server'));
    fs.symlinkSync(path.join(outside, 'server'), candidateServer);
    await assert.rejects(() => s.service.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'CANDIDATE_JAR_UNSAFE');
    assert.equal(fs.existsSync(path.join(s.dir, 'migration-backup', s.mid)), false);
    fs.rmSync(outside, { recursive: true, force: true });
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('post-backup fixture mutation is caught inside DB transaction; owned backup cleaned, live unchanged', async () => {
  const mutations = [
    [(s) => s.db.prepare('UPDATE instance_core_receipt SET artifact_sha256=? WHERE id=?').run('a'.repeat(64), s.old.receiptId), 'OLD_RECEIPT_CHANGED'],
    [(s) => s.db.prepare('UPDATE instance_migration_txn SET phase=? WHERE migration_id=?').run('backup_ready', s.mid), 'MIGRATION_CHANGED'],
    [(s) => s.db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,?,?,?,?)').run(s.instance.id, 99999, 'tok', '/x/java', Date.now()), 'INSTANCE_PROCESS_PRESENT'],
  ];
  for (const [mutate, code] of mutations) {
    const s = await seed();
    try {
      const before = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
      const svc = new MigrationBackupPrepare({
        db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir,
        resolveTrialEvidence: async () => s.evidence,
        afterBackup: async () => { mutate(s); },
      });
      await assert.rejects(() => svc.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === code, code);
      assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), before);
      assert.equal(fs.existsSync(path.join(s.dir, 'migration-backup', s.mid)), false, `${code} must not leave backup`);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('backupRoot symlink outside dataDir rejected; exact UUID required', async () => {
  const s = await seed();
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-backup-root-outside-'));
    fs.symlinkSync(outside, path.join(s.dir, 'migration-backup'));
    await assert.rejects(() => s.service.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'BACKUP_ROOT_UNSAFE');
    assert.deepEqual(fs.readdirSync(outside), [], 'outside directory must remain untouched');
    await assert.rejects(() => s.service.prepare({ migrationId: 'not-a-uuid', lockToken: s.lockToken }), (e) => e.code === 'BAD_REQUEST');
    fs.rmSync(outside, { recursive: true, force: true });
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('display copy hash mismatch before manifest is rejected and owned backup cleaned', async () => {
  const s = await seed();
  try {
    fs.writeFileSync(path.join(s.root, '.mc-core.json'), '{"display":true}\n');
    const svc = new MigrationBackupPrepare({
      db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir,
      resolveTrialEvidence: async () => s.evidence,
      afterDisplayCopy: async ({ displayTarget }) => { fs.chmodSync(displayTarget, 0o644); fs.writeFileSync(displayTarget, Buffer.alloc(Buffer.byteLength('{"display":true}\n'), 0x78)); },
    });
    const before = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
    await assert.rejects(() => svc.prepare({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'BACKUP_DISPLAY_MISMATCH');
    assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), before);
    assert.equal(fs.existsSync(path.join(s.dir, 'migration-backup', s.mid)), false);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'trial_attested');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});
