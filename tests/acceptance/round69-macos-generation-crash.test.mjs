// Round69: actual child SIGKILL after guarded synced rename/journal stage and
// after real temp SQLite receipt commit; parent reopens real DB and read-only
// observers, recovers precommit only; committed untouched. Test-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { projectGenerationDbState } from '../../backend/runtime/new-instance-generation-db-evidence.js';
import { classifyGenerationSwitch } from '../../backend/runtime/new-instance-generation-protocol.js';
import { observeGenerationFilesystem } from '../../backend/runtime/new-instance-generation-observer.js';
import { readGenerationPhases } from '../../backend/runtime/new-instance-generation-journal.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CHILD = path.join(ROOT, 'tests/acceptance/round69-generation-crash-child.mjs');
const C_SRC = path.join(ROOT, 'tests/acceptance/round67-macos-generation-move.c');
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => createHash('sha256').update(String(x)).digest('hex');
function temp() { return fs.realpathSync(fs.mkdtempSync('/private/tmp/mc001-r67-r69-crash-')); }
function marker(root) { const f = path.join(root, '.owner'); fs.writeFileSync(f, 'mc001-r67-owned-temp-v1\n'); fs.chmodSync(f, 0o444); }
function tree(dir, label) { fs.mkdirSync(path.join(dir, 'world'), { recursive: true }); fs.writeFileSync(path.join(dir, 'server.jar'), `${label}-jar`); fs.writeFileSync(path.join(dir, 'world/level.dat'), `${label}-level`); }
function readTree(dir) { return { jar: fs.readFileSync(path.join(dir, 'server.jar'), 'utf8'), level: fs.readFileSync(path.join(dir, 'world/level.dat'), 'utf8') }; }
function witness(dir, generationId) {
  const st = fs.lstatSync(dir);
  const files = ['server.jar', 'world/level.dat'].map((rel) => ({ rel, size: fs.statSync(path.join(dir, rel)).size, sha256: createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex') }));
  return { generationId, dev: st.dev, ino: st.ino, files, contentDigest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex') };
}
function compile(bin) { const r = spawnSync('clang', ['-O2', '-Wall', '-Wextra', '-mmacosx-version-min=13.0', '-o', bin, C_SRC], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); }
function waitReady(child) {
  return new Promise((resolve, reject) => {
    let buf = ''; const timer = setTimeout(() => reject(new Error('child ready timeout')), 15000);
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        if (line.startsWith('R69_READY ')) { clearTimeout(timer); resolve(JSON.parse(line.slice('R69_READY '.length))); }
      }
    });
    child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`child exited before ready ${code}/${signal}`)); });
  });
}
function killAndWait(child, pid) {
  const start = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' });
  assert.equal(start.status, 0); assert.ok(start.stdout.trim());
  process.kill(pid, 'SIGKILL');
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
}
function setupDb(base) {
  const dbPath = path.join(base, 'data/mc001.sqlite');
  const db = openDatabase(dbPath, fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
  const bus = new EventBus({ bufferSize: 20 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: base });
  const instance = instanceService.create({ name: 'r69', mcVersion: '1.21.4', core: 'paper', port: 37069 });
  const receipts = new CoreReceiptStore({ db, locks: null, allowTestInsert: true });
  const old = receipts.recordFixture({ instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4', artifactSha256: SHA('old'), artifactSize: 10, artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/old/server.jar' });
  const mid = U(200), attId = U(201), newReceiptId = U(202), nonce = U(203);
  const now = Date.now(); const artifactSha = SHA('new');
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(base, 'candidate'), null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,trial_attestation_id,old_receipt_id,new_receipt_id,operation_id,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, 'promoted', 'paper', 'paper', '1.21.5', artifactSha, 10, 'https://fill-data.papermc.io/v1/objects/new/server.jar', artifactSha, attId, old.receiptId, newReceiptId, 'r69-op', now, now);
  db.prepare('UPDATE instance_migration_txn SET java_runtime_id=?, java_snapshot_json=? WHERE migration_id=?').run('rt69', '{"id":"rt69"}', mid);
  db.prepare(`INSERT INTO instance_migration_trial_attestation
    (id,migration_id,artifact_sha256,candidate_jar_sha256,runtime_id,runtime_snapshot_json,port,loopback,ready_kind,evidence_sha256,attested_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(attId, mid, artifactSha, artifactSha, 'rt69', '{"id":"rt69"}', 40000, 1, 'mc-ready', SHA('evidence'), now);
  db.close();
  return { dbPath, instanceId: instance.id, migrationId: mid, nonce, oldReceiptId: old.receiptId, newReceiptId };
}
function cleanupDir(dir) { if (!dir) return; try { fs.chmodSync(dir, 0o755); } catch { /* ignore */ } fs.rmSync(dir, { recursive: true, force: true }); }

test('Round69 actual child SIGKILL after guarded rename+synced journal: parent recovers precommit', { skip: process.platform !== 'darwin' }, async () => {
  const base = temp(); const gen = path.join(base, 'gen'); const journal = path.join(base, 'journal'); fs.mkdirSync(gen); fs.mkdirSync(journal); marker(gen);
  tree(path.join(gen, 'root'), 'OLD'); tree(path.join(gen, 'new'), 'NEW');
  const bin = path.join(base, 'move-probe'); compile(bin);
  const dbInfo = setupDb(path.join(base, 'db'));
  const ids = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) };
  const env = { ...process.env, R69_MODE: 'fs', R69_GEN: gen, R69_C_BIN: bin, R69_JOURNAL: journal, R69_INSTANCE_ID: ids.instanceId, R69_NONCE: ids.nonce, R69_OLD_GEN: ids.oldGenerationId, R69_NEW_GEN: ids.newGenerationId, R69_OLD_RECEIPT: ids.oldReceiptId, R69_NEW_RECEIPT: ids.newReceiptId };
  const cp = (await import('node:child_process')).spawn(process.execPath, [CHILD], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready;
  try {
    ready = await waitReady(cp);
    assert.equal(ready.pid, cp.pid, 'exact owned child PID');
    const exited = await killAndWait(cp, cp.pid);
    assert.equal(exited.signal, 'SIGKILL');
    // Parent reopens real SQLite; child made no DB commit.
    const db = openDatabase(dbInfo.dbPath, fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
    try {
      const dbState = projectGenerationDbState({ db, instanceId: dbInfo.instanceId, migrationId: dbInfo.migrationId, intentNonce: dbInfo.nonce });
      assert.equal(dbState.db, 'old');
      const phases = await readGenerationPhases({ journalParent: journal, instanceId: ids.instanceId, nonce: ids.nonce });
      assert.equal(phases.latestPhase, 'new_installed'); assert.equal(phases.authorization, false);
      const observed = await observeGenerationFilesystem({ instanceRoot: path.join(gen, 'root'), oldGenerationRoot: path.join(gen, 'oldgen'), stagingRoot: path.join(gen, 'new'), intent: ids, witness: { old: witness(path.join(gen, 'oldgen'), ids.oldGenerationId), new: witness(path.join(gen, 'root'), ids.newGenerationId) } });
      assert.equal(observed.observed.fs, 'new_installed');
      const decision = classifyGenerationSwitch({ schemaVersion: 1, intent: { schemaVersion: 1, ...ids, durableIntent: true, intentFsync: true, phase: 'new_installed' }, observed: { ...observed.observed, db: dbState.db, oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false }, decision: 'auto' });
      assert.equal(decision.action, 'rollback_old');
    } finally { db.close(); }
    // Actual precommit recovery.
    const fd = fs.openSync(gen, 'r');
    try {
      for (const modeName of ['rollback-root-to-new', 'rollback-oldgen-to-root']) {
        const r = spawnSync(bin, [modeName], { stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
      }
    } finally { fs.closeSync(fd); }
    assert.deepEqual(readTree(path.join(gen, 'root')), { jar: 'OLD-jar', level: 'OLD-level' });
    assert.equal(fs.existsSync(path.join(gen, 'oldgen')), false);
    // Historical journal after rollback must not authorize: observer old_intact,
    // journal still new_installed -> explicit hold; quarantine test journal.
    const after = await observeGenerationFilesystem({ instanceRoot: path.join(gen, 'root'), oldGenerationRoot: path.join(gen, 'oldgen'), stagingRoot: path.join(gen, 'new'), intent: ids, witness: { old: witness(path.join(gen, 'root'), ids.oldGenerationId), new: witness(path.join(gen, 'new'), ids.newGenerationId) } });
    assert.equal(after.observed.fs, 'old_intact');
    const held = classifyGenerationSwitch({ schemaVersion: 1, intent: { schemaVersion: 1, ...ids, durableIntent: true, intentFsync: true, phase: 'new_installed' }, observed: { ...after.observed, db: 'old', oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false }, decision: 'auto' });
    assert.equal(held.action, 'hold'); assert.equal(held.reason, 'PHASE_AHEAD_OR_LAG_TOO_LARGE');
    const quarantine = `${journal}-aborted-quarantined`; fs.renameSync(journal, quarantine);
    assert.equal(fs.existsSync(journal), false); assert.equal(fs.existsSync(quarantine), true);
    console.log('ROUND69-CRASH-FS ' + JSON.stringify({ pid: ready.pid, signal: 'SIGKILL', journalLatest: 'new_installed', db: 'old', action: 'rollback_old', recovered: true, held: true, quarantined: true, authorization: false }));
  } finally {
    if (cp.exitCode === null && cp.signalCode === null) { try { process.kill(cp.pid, 'SIGKILL'); } catch { /* ignore */ } }
    cleanupDir(base);
  }
});

test('Round69 actual child SIGKILL after FS move/journal + temp DB commit: committed untouched, phase-lag, residual lease observed', { skip: process.platform !== 'darwin' }, async () => {
  const base = temp(); const gen = path.join(base, 'gen'); const journal = path.join(base, 'journal'); fs.mkdirSync(gen); fs.mkdirSync(journal); marker(gen);
  tree(path.join(gen, 'root'), 'OLD'); tree(path.join(gen, 'new'), 'NEW');
  const bin = path.join(base, 'move-probe'); compile(bin);
  const dbInfo = setupDb(path.join(base, 'db'));
  const ids = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) };
  const wOld = witness(path.join(gen, 'root'), ids.oldGenerationId); const wNew = witness(path.join(gen, 'new'), ids.newGenerationId);
  const env = { ...process.env, R69_MODE: 'db', R69_DB: dbInfo.dbPath, R69_DB_SCOPE: path.join(base, 'db'), R69_INSTANCE_ID: dbInfo.instanceId, R69_MIGRATION_ID: dbInfo.migrationId, R69_NONCE: dbInfo.nonce,
    R69_GEN: gen, R69_C_BIN: bin, R69_JOURNAL: journal, R69_JOURNAL_INSTANCE_ID: ids.instanceId, R69_JOURNAL_NONCE: ids.nonce, R69_OLD_GEN: ids.oldGenerationId, R69_NEW_GEN: ids.newGenerationId, R69_JOURNAL_OLD_RECEIPT: ids.oldReceiptId, R69_JOURNAL_NEW_RECEIPT: ids.newReceiptId };
  const cp = (await import('node:child_process')).spawn(process.execPath, [CHILD], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const ready = await waitReady(cp);
    assert.equal(ready.pid, cp.pid); assert.equal(ready.stage, 'db_committed');
    assert.equal(ready.fs, 'new_installed'); assert.equal(ready.journal, 'new_installed');
    const exited = await killAndWait(cp, cp.pid);
    assert.equal(exited.signal, 'SIGKILL');
    const db = openDatabase(dbInfo.dbPath, fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
    try {
      const dbState = projectGenerationDbState({ db, instanceId: dbInfo.instanceId, migrationId: dbInfo.migrationId, intentNonce: dbInfo.nonce });
      assert.equal(dbState.db, 'new_committed'); assert.equal(dbState.publicationAuthorized, false);
      assert.equal(db.prepare("SELECT status FROM instance_core_receipt WHERE id=?").get(dbInfo.oldReceiptId).status, 'superseded');
      assert.equal(db.prepare("SELECT status FROM instance_core_receipt WHERE id=?").get(dbInfo.newReceiptId).status, 'active');
      // Residual child lease is observed/read-only; do not clean or claim it.
      const lease = db.prepare('SELECT owner_pid, owner_token, expires_at_ms FROM instance_operation_lock WHERE instance_id=?').get(dbInfo.instanceId);
      assert.ok(lease); assert.equal(lease.owner_pid, ready.pid); assert.ok(lease.owner_token); assert.ok(Number.isInteger(lease.expires_at_ms));
      const phases = await readGenerationPhases({ journalParent: journal, instanceId: ids.instanceId, nonce: ids.nonce });
      assert.equal(phases.latestPhase, 'new_installed'); assert.equal(phases.authorization, false);
      const observed = await observeGenerationFilesystem({ instanceRoot: path.join(gen, 'root'), oldGenerationRoot: path.join(gen, 'oldgen'), stagingRoot: path.join(gen, 'new'), intent: ids, witness: { old: wOld, new: wNew } });
      assert.equal(observed.observed.fs, 'new_installed');
      // Phase lag 1 is enough for finalize; committed never rollback.
      const decision = classifyGenerationSwitch({ schemaVersion: 1, intent: { schemaVersion: 1, ...ids, durableIntent: true, intentFsync: true, phase: 'new_installed' }, observed: { ...observed.observed, db: dbState.db, oldReceiptActive: false, newReceiptActive: true, instanceTargetMetadata: true }, decision: 'rollback' });
      assert.equal(decision.action, 'finalize_committed'); assert.equal(decision.publicationAuthorized, false);
      assert.deepEqual(readTree(path.join(gen, 'root')), { jar: 'NEW-jar', level: 'NEW-level' });
      assert.deepEqual(readTree(path.join(gen, 'oldgen')), { jar: 'OLD-jar', level: 'OLD-level' });
      assert.equal(fs.existsSync(path.join(gen, 'new')), false, 'committed roots untouched; no rollback');
      console.log('ROUND69-CRASH-DB ' + JSON.stringify({ pid: ready.pid, signal: 'SIGKILL', db: 'new_committed', fs: 'new_installed', journalPhase: 'new_installed', phaseLag: 1, committedUntouched: true, residualLease: true, leaseCleaned: false, action: 'finalize_committed', authorization: false }));
    } finally { db.close(); }
  } finally {
    if (cp.exitCode === null && cp.signalCode === null) { try { process.kill(cp.pid, 'SIGKILL'); } catch { /* ignore */ } }
    cleanupDir(base);
  }
});
