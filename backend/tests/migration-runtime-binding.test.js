import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { JavaService } from '../runtime/java-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { MigrationRuntimeBinding } from '../runtime/migration-runtime-binding.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const JDK17 = fileURLToPath(new URL('../../.local/managed-jdks/temurin-17/Contents/Home/bin/java', import.meta.url));
const SHA = (s) => createHash('sha256').update(s).digest('hex');
const EXE_SHA = () => createHash('sha256').update(fs.readFileSync(JDK17)).digest('hex');
function journal(db, mid) { return db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(mid); }

async function seed({ targetVersion = '1.20.4', withBinding = true, phase = 'candidate_ready', bound = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r45-runtime-'));
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 20 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const java = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [path.dirname(path.dirname(path.dirname(JDK17)))] });
  const instance = instanceService.create({ name: `r45-${targetVersion}`, mcVersion: '1.20.4', core: 'vanilla', port: 36961 }, { actor: 'round45-test', requestId: null });
  if (withBinding) {
    const rt = java.importRuntime({ absPath: JDK17, consentToProbeJava: true }, { actor: 'round45-test' }).runtime;
    java.setBinding(instance.id, { runtimeId: rt.id, confirm: true }, { actor: 'round45-test' });
  }
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: `r45-${process.pid}` });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-r45-bind' });
  const mid = '01a00000-0000-7000-8000-000000000451';
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, instance.id, '1.20.4', 'vanilla', '1.20.4', targetVersion, 'paper', targetVersion, 'prepared',
    path.join(dir, 'candidate'), null, JSON.stringify({ sameGameVersion: true }), now, now,
  );
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     artifact_source_url, candidate_jar_sha256, old_receipt_id, operation_id, trial_attestation_id,
     java_runtime_id, java_snapshot_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, phase, 'paper', 'paper', targetVersion, SHA('paper'), 100,
    'https://fill-data.papermc.io/x/paper.jar', SHA('paper'), 'old-receipt', lock.operationId, null,
    bound ? 'already-runtime' : null, bound ? '{"forged":true}' : null, now, now,
  );
  const service = new MigrationRuntimeBinding({ db, instances, bindings, runtimes, locks });
  return { dir, db, instance, instanceService, locks, lockToken: lock.ownerToken, mid, service, runtimes, bindings };
}

test('Round45 runtime binding freezes exact selected compatible binding snapshot; no caller snapshot', async () => {
  const s = await seed();
  try {
    assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken, snapshot: { forged: true } }), (e) => e.status === 400);
    assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: 'wrong-token' }), (e) => e.details?.code === 'RUNTIME_LOCK_PROOF_MISSING');
    const out = s.service.bind({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(out.status, 'runtime_bound');
    assert.equal(out.javaMajor, 17);
    assert.match(out.runtimeId, /^[0-9a-z-]+$/);
    assert.match(out.snapshotDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(Object.values(out).some((v) => typeof v === 'string' && path.isAbsolute(v)), false, 'no absolute paths');
    const txn = s.db.prepare('SELECT phase,java_runtime_id,java_snapshot_json FROM instance_migration_txn WHERE migration_id=?').get(s.mid);
    assert.equal(txn.phase, 'candidate_ready');
    assert.equal(txn.java_runtime_id, out.runtimeId);
    const snap = JSON.parse(txn.java_snapshot_json);
    assert.equal(snap.runtimeId, out.runtimeId);
    assert.equal(snap.version, '17.0.21+9');
    assert.equal(snap.arch, 'arm64');
    assert.equal(snap.runtimeSha256, EXE_SHA());
    assert.equal(snap.executableSize, fs.statSync(JDK17).size);
    assert.equal(snap.runtimeSha256Source, 'executable-bytes');
    assert.equal(path.isAbsolute(snap.absPath), true);
    assert.equal(snap.bindingId, s.bindings.activeForInstance(s.instance.id).id);
    assert.equal(txn.phase, 'candidate_ready');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(s.instance.id).c, 0);
    console.log('ROUND45-RUNTIME-BIND ' + JSON.stringify({ status: 'runtime_bound', javaMajor: 17, version: snap.version, snapshotDigest: out.snapshotDigest, callerSnapshotAccepted: false, launch: false }));
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('Round45 runtime binding corruption matrix fails closed without journal mutation', async () => {
  {
    const s = await seed({ withBinding: false });
    try { const before = { ...journal(s.db, s.mid) }; assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'JAVA_BINDING_REQUIRED'); assert.deepEqual({ ...journal(s.db, s.mid) }, before); }
    finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed({ targetVersion: '1.21.4' });
    try { const before = { ...journal(s.db, s.mid) }; assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'JAVA_MAJOR_MISMATCH'); assert.deepEqual({ ...journal(s.db, s.mid) }, before); }
    finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed({ phase: 'trial_attested' });
    try { const before = { ...journal(s.db, s.mid) }; assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'MIGRATION_NOT_CANDIDATE_READY'); assert.deepEqual({ ...journal(s.db, s.mid) }, before); }
    finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed({ bound: true });
    try { const before = { ...journal(s.db, s.mid) }; assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'RUNTIME_ALREADY_BOUND'); assert.deepEqual({ ...journal(s.db, s.mid) }, before); }
    finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed();
    try { s.db.prepare('UPDATE instance_migration_txn SET operation_id=? WHERE migration_id=?').run('other-op', s.mid); const before = { ...journal(s.db, s.mid) }; assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'RUNTIME_OPERATION_MISMATCH'); assert.deepEqual({ ...journal(s.db, s.mid) }, before); }
    finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed();
    try { const before = { ...journal(s.db, s.mid) }; s.db.prepare("UPDATE runtime_java SET state='deprecated' WHERE id=(SELECT runtime_id FROM instance_java_binding WHERE instance_id=? AND retired_at_ms IS NULL)").run(s.instance.id); assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'RUNTIME_NOT_ACTIVE'); assert.deepEqual({ ...journal(s.db, s.mid) }, before); }
    finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});


test('Round45 executable SHA pinning: known registry sha, mismatch, symlink path reject; entire journal unchanged', async () => {
  const actual = EXE_SHA();
  {
    const s = await seed();
    try {
      const runtimeId = s.bindings.activeForInstance(s.instance.id).runtimeId;
      s.db.prepare('UPDATE runtime_java SET sha256=? WHERE id=?').run(actual, runtimeId);
      const out = s.service.bind({ migrationId: s.mid, lockToken: s.lockToken });
      const snap = JSON.parse(journal(s.db, s.mid).java_snapshot_json);
      assert.equal(snap.runtimeSha256, actual);
      assert.equal(snap.runtimeSha256Source, 'runtime-registry');
      assert.match(out.snapshotDigest, /^sha256:[0-9a-f]{64}$/);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed();
    try {
      const before = { ...journal(s.db, s.mid) };
      const runtimeId = s.bindings.activeForInstance(s.instance.id).runtimeId;
      s.db.prepare('UPDATE runtime_java SET sha256=? WHERE id=?').run('a'.repeat(64), runtimeId);
      assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'RUNTIME_EXECUTABLE_SHA_MISMATCH');
      assert.deepEqual({ ...journal(s.db, s.mid) }, before);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed();
    try {
      const before = { ...journal(s.db, s.mid) };
      const link = path.join(s.dir, 'linked-java');
      fs.symlinkSync(JDK17, link);
      const runtimeId = s.bindings.activeForInstance(s.instance.id).runtimeId;
      s.db.prepare('UPDATE instance_java_binding SET resolved_abs_path=? WHERE instance_id=? AND retired_at_ms IS NULL').run(link, s.instance.id);
      s.db.prepare('UPDATE runtime_java SET abs_path=?, real_path=? WHERE id=?').run(link, link, runtimeId);
      assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'RUNTIME_PATH_SYMLINK_CHANGED');
      assert.deepEqual({ ...journal(s.db, s.mid) }, before);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('managed migration binding uses its archive digest for provenance and pins launcher bytes separately', async () => {
  const s = await seed();
  try {
    const binding = s.bindings.activeForInstance(s.instance.id);
    const archiveDigest = SHA('archive with a distinct digest');
    s.db.prepare("UPDATE runtime_java SET kind='managed',sha256=?,pinned_by_user=0 WHERE id=?").run(archiveDigest,binding.runtimeId);
    assert.throws(() => s.service.bind({ migrationId: s.mid, lockToken: s.lockToken }),
      (error) => error.details?.code === 'RUNTIME_ARCHIVE_BINDING_MISMATCH');
    s.db.prepare('UPDATE instance_java_binding SET checksum=? WHERE id=?').run(archiveDigest,binding.id);
    s.service.bind({ migrationId: s.mid, lockToken: s.lockToken });
    const observed = JSON.parse(journal(s.db,s.mid).java_snapshot_json);
    assert.equal(observed.runtimeSha256,EXE_SHA());
    assert.equal(observed.runtimeSha256Source,'executable-bytes');
    assert.notEqual(observed.runtimeSha256,archiveDigest);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});
