import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { MigrationBackupPrepare } from '../../backend/runtime/migration-backup-prepare.js';
import { MigrationPublicationReconciler } from '../../backend/runtime/migration-publication-reconcile.js';
import { MigrationKnownOldTransition, KNOWN_OLD_CONFIRMATION } from '../../backend/runtime/migration-known-old-transition.js';

const MIGRATIONS = fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url));
const CHILD = fileURLToPath(new URL('./round26/known-old-crash-child.mjs', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');
function treeHash(root) {
  const lines = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) lines.push(`${path.relative(root, full)}\0${st.size}\0${sha(fs.readFileSync(full))}`);
    }
  };
  walk(root);
  return sha(lines.join('\n'));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

async function seed(name, port) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc001-r26-crash-'));
  const nonce = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dir, '.round26-fixture'), nonce, { flag: 'wx', mode: 0o600 });
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name, mcVersion: '1.21.4', core: 'paper', port });
  const root = instance.isolation.rootDir;
  const locks = new InstanceLocks({ db, bootId: `seed-${port}` });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: `op-seed-${port}` });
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
  const attId = `eval-crash-${port}`;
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
    candidateSha, old.receiptId, `op-crash-${port}`, attId, 'rt21', '{"id":"rt21"}', now, now,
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
  await lock.release();
  db.close();
  return { dir, nonce, instanceId: instance.id, mid, root, oldBytes, oldReceiptId: old.receiptId };
}

function waitChild(child, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child timeout')), timeoutMs);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

test('real SIGKILL after precommit+rename; reconcile old + known-old commit; B full hash unchanged', async () => {
  const a = await seed('crash-a', 37301);
  const b = await seed('crash-b', 37302);
  let child = null;
  try {
    const bLive = fs.readFileSync(path.join(b.root, 'server', 'server.jar'));
    const bFiles = fs.readdirSync(b.root).sort();
    const bTreeBefore = treeHash(b.root);
    child = spawn(process.execPath, [CHILD, a.dir, a.mid, a.nonce], { stdio: ['ignore', 'ignore', 'inherit'] });
    const pid = child.pid;
    const exited = await waitChild(child);
    assert.equal(exited.signal, 'SIGKILL', 'child must die abruptly, not cleanup');
    for (let i = 0; i < 30 && pidAlive(pid); i++) await sleep(100);
    assert.equal(pidAlive(pid), false, 'owned child PID gone');

    const db = openDatabase(path.join(a.dir, 'data', 'mc001.sqlite'), MIGRATIONS);
    try {
      assert.equal(db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(a.mid).phase, 'promoted');
      assert.equal(db.prepare('SELECT state FROM instance_migration WHERE id=?').get(a.mid).state, 'prepared');
      assert.notEqual(sha(fs.readFileSync(path.join(a.root, 'server', 'server.jar'))), sha(a.oldBytes), 'live is candidate before reconcile');
    } finally { db.close(); }

    const db2 = openDatabase(path.join(a.dir, 'data', 'mc001.sqlite'), MIGRATIONS);
    const instances = new InstanceRepository(db2);
    const locks = new InstanceLocks({ db: db2, ownerPid: process.pid, bootId: `parent-${process.pid}`, staleGraceMs: 0 });
    const audit = new AuditRepository(db2);
    const receipts = new CoreReceiptStore({ db: db2, locks, installerVersion: 'round26' });
    const lock = await locks.acquire(a.instanceId, { purpose: 'core-write', operationId: 'parent-reconcile' });
    try {
      const reconciler = new MigrationPublicationReconciler({ db: db2, instances, receipts, locks, dataDir: a.dir });
      const rec = await reconciler.reconcile({ migrationId: a.mid, lockToken: lock.ownerToken });
      assert.equal(rec.status, 'recovered_old');
      assert.equal(sha(fs.readFileSync(path.join(a.root, 'server', 'server.jar'))), sha(a.oldBytes));
      const transition = new MigrationKnownOldTransition({ db: db2, instances, receipts, locks, dataDir: a.dir });
      const proof = await transition.inspectKnownOld({ migrationId: a.mid, lockToken: lock.ownerToken });
      const out = transition.commitRolledBack({ migrationId: a.mid, lockToken: lock.ownerToken, confirmation: KNOWN_OLD_CONFIRMATION, proof });
      assert.equal(out.status, 'rolled_back');
      assert.equal(db2.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(a.mid).phase, 'rolled_back');
      assert.equal(db2.prepare('SELECT state FROM instance_migration WHERE id=?').get(a.mid).state, 'rolled_back');
    } finally { await lock.release(); db2.close(); }

    assert.deepEqual(fs.readFileSync(path.join(b.root, 'server', 'server.jar')), bLive, 'B live hash unchanged');
    assert.deepEqual(fs.readdirSync(b.root).sort(), bFiles, 'B files unchanged');
    assert.equal(treeHash(b.root), bTreeBefore, 'B full tree hash unchanged');
    const bDb = openDatabase(path.join(b.dir, 'data', 'mc001.sqlite'), MIGRATIONS);
    try {
      assert.equal(bDb.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(b.mid).phase, 'backup_ready');
      assert.equal(bDb.prepare('SELECT state FROM instance_migration WHERE id=?').get(b.mid).state, 'prepared');
    } finally { bDb.close(); }
    console.log('ROUND26-EVIDENCE ' + JSON.stringify({ childPid: pid, childSignal: exited.signal, aMigrationId: a.mid, bMigrationId: b.mid, bTreeHash: bTreeBefore, bLiveSha256: sha(bLive), aRolledBack: true, bPhase: 'backup_ready', bState: 'prepared', noCli: true, noApi: true }));
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = waitChild(child);
      child.kill('SIGKILL');
      await exited;
    }
    for (const { dir, nonce } of [a, b]) {
      assert.equal(fs.realpathSync(dir), dir);
      assert.equal(path.dirname(dir), fs.realpathSync(os.tmpdir()));
      assert.match(path.basename(dir), /^mc001-r26-crash-[A-Za-z0-9]+$/);
      assert.equal(fs.readFileSync(path.join(dir, '.round26-fixture'), 'utf8'), nonce);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
