// Round68: synthetic macOS whole-tree RENAME_EXCL switch + real SQLite receipt
// transaction + DB evidence. Test-only; no production wiring/DB schema/FS roots.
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
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { MigrationReceiptTransaction } from '../../backend/runtime/migration-receipt-transaction.js';
import { projectGenerationDbState } from '../../backend/runtime/new-instance-generation-db-evidence.js';
import { classifyGenerationSwitch } from '../../backend/runtime/new-instance-generation-protocol.js';
import { observeGenerationFilesystem } from '../../backend/runtime/new-instance-generation-observer.js';
import { persistGenerationIntent, appendGenerationPhase, readGenerationPhases } from '../../backend/runtime/new-instance-generation-journal.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const C_SRC = path.join(ROOT, 'tests/acceptance/round67-macos-generation-move.c');
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => createHash('sha256').update(String(x)).digest('hex');
const digestFiles = (files) => createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex');
function temp() { return fs.realpathSync(fs.mkdtempSync('/private/tmp/mc001-r67-r68-db-')); }
function marker(root) { const f = path.join(root, '.owner'); fs.writeFileSync(f, 'mc001-r67-owned-temp-v1\n'); fs.chmodSync(f, 0o444); }
function tree(dir, label) { fs.mkdirSync(path.join(dir, 'world'), { recursive: true }); fs.writeFileSync(path.join(dir, 'server.jar'), `${label}-jar`); fs.writeFileSync(path.join(dir, 'world/level.dat'), `${label}-level`); }
function readTree(dir) { return { jar: fs.readFileSync(path.join(dir, 'server.jar'), 'utf8'), level: fs.readFileSync(path.join(dir, 'world/level.dat'), 'utf8') }; }
function witness(dir, generationId) {
  const st = fs.lstatSync(dir);
  const files = ['server.jar', 'world/level.dat'].map((rel) => ({ rel, size: fs.statSync(path.join(dir, rel)).size, sha256: createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex') }));
  return { generationId, dev: st.dev, ino: st.ino, files, contentDigest: digestFiles(files) };
}
function runMove(bin, gen, mode) {
  const fd = fs.openSync(gen, 'r');
  try {
    const r = spawnSync(bin, [mode], { stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8' });
    assert.equal(r.status, 0, `${mode}: ${r.stderr}`);
    return JSON.parse(r.stdout.trim());
  } finally { fs.closeSync(fd); }
}
async function setupDb(base) {
  const db = openDatabase(path.join(base, 'data/mc001.sqlite'), fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
  const bus = new EventBus({ bufferSize: 20 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: base });
  const instance = instanceService.create({ name: 'r68', mcVersion: '1.21.4', core: 'paper', port: 37068 });
  const locks = new InstanceLocks({ db, bootId: `r68-${process.pid}` });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'r68-op' });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const old = receipts.recordFixture({ instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4', artifactSha256: SHA('old'), artifactSize: 10, artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/old/server.jar' });
  const mid = U(100), attId = U(101), newReceiptId = U(102);
  const now = Date.now(); const artifactSha = SHA('new');
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(base, 'candidate'), null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,trial_attestation_id,old_receipt_id,new_receipt_id,operation_id,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, 'promoted', 'paper', 'paper', '1.21.5', artifactSha, 10, 'https://fill-data.papermc.io/v1/objects/new/server.jar', artifactSha, attId, old.receiptId, newReceiptId, 'r68-op', now, now);
  db.prepare('UPDATE instance_migration_txn SET java_runtime_id=?, java_snapshot_json=? WHERE migration_id=?').run('rt68', '{"id":"rt68"}', mid);
  db.prepare(`INSERT INTO instance_migration_trial_attestation
    (id,migration_id,artifact_sha256,candidate_jar_sha256,runtime_id,runtime_snapshot_json,port,loopback,ready_kind,evidence_sha256,attested_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(attId, mid, artifactSha, artifactSha, 'rt68', '{"id":"rt68"}', 40000, 1, 'mc-ready', SHA('evidence'), now);
  return { db, instance, locks, lockToken: lock.ownerToken, receipts, old, mid, newReceiptId, nonce: U(9) };
}
function cleanupDir(dir) { if (!dir) return; try { fs.chmodSync(dir, 0o755); } catch { /* ignore */ } fs.rmSync(dir, { recursive: true, force: true }); }
function noRollbackAfterCommit(dbEvidence, decision) {
  if (dbEvidence.db === 'new_committed') throw Object.assign(new Error('committed generation must not rollback'), { code: 'GENERATION_ROLLBACK_AFTER_COMMIT_FORBIDDEN' });
  if (decision.action !== 'rollback_old') throw Object.assign(new Error('classifier did not authorize rollback'), { code: 'GENERATION_ROLLBACK_NOT_ALLOWED' });
}

test('Round68 committed irreversible; precommit rollback; aborted journal quarantined; explicit no-rollback guard', { skip: process.platform !== 'darwin' }, async () => {
  const base = temp(); const gen = path.join(base, 'gen');
  const journalA = path.join(base, 'journal-A'); const journalB = path.join(base, 'journal-B');
  fs.mkdirSync(gen); fs.mkdirSync(journalA); fs.mkdirSync(journalB); marker(gen);
  tree(path.join(gen, 'root'), 'OLD'); tree(path.join(gen, 'new'), 'NEW');
  const bin = path.join(base, 'move-probe');
  const cc = spawnSync('clang', ['-O2', '-Wall', '-Wextra', '-mmacosx-version-min=13.0', '-o', bin, C_SRC], { encoding: 'utf8' });
  assert.equal(cc.status, 0, cc.stderr);
  const intent = { schemaVersion: 1, instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5), phase: 'prepared' };
  const pa = await persistGenerationIntent({ journalParent: journalA, intent });
  const db1 = await setupDb(path.join(base, 'db1')); const db2 = await setupDb(path.join(base, 'db2'));
  try {
    const witnessOld = witness(path.join(gen, 'root'), U(2)); const witnessNew = witness(path.join(gen, 'new'), U(3));
    // A: post-rename pre-DB.
    runMove(bin, gen, 'old-to-oldgen');
    await appendGenerationPhase({ journalParent: journalA, instanceId: U(1), nonce: U(9), phase: 'old_moved', authority: pa.authority });
    runMove(bin, gen, 'new-to-root');
    await appendGenerationPhase({ journalParent: journalA, instanceId: U(1), nonce: U(9), phase: 'new_installed', authority: pa.authority });
    const dbOld = projectGenerationDbState({ db: db1.db, instanceId: db1.instance.id, migrationId: db1.mid, intentNonce: db1.nonce });
    assert.equal(dbOld.db, 'old');
    const fsNew = { fs: 'new_installed', oldRootPresent: false, oldGenerationPresent: true, newRootPresent: true, stagingPresent: false };
    const intentA = { schemaVersion: 1, instanceId: db1.instance.id, nonce: db1.nonce, oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: db1.old.receiptId, newReceiptId: db1.newReceiptId, durableIntent: true, intentFsync: true, phase: 'new_installed' };
    let decision = classifyGenerationSwitch({ schemaVersion: 1, intent: intentA, observed: { ...fsNew, db: dbOld.db, oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false }, decision: 'auto' });
    assert.equal(decision.action, 'rollback_old');
    runMove(bin, gen, 'rollback-root-to-new'); runMove(bin, gen, 'rollback-oldgen-to-root');
    assert.deepEqual(readTree(path.join(gen, 'root')), { jar: 'OLD-jar', level: 'OLD-level' });
    // Aborted journal cannot authorize the rolled-back FS: observer says old_intact,
    // journal phase new_installed -> classifier holds (phase ahead).
    const observed = await observeGenerationFilesystem({ instanceRoot: path.join(gen, 'root'), oldGenerationRoot: path.join(gen, 'oldgen'), stagingRoot: path.join(gen, 'new'), intent: { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3) }, witness: { old: witnessOld, new: witnessNew } });
    assert.equal(observed.observed.fs, 'old_intact');
    decision = classifyGenerationSwitch({ schemaVersion: 1, intent: intentA, observed: { ...observed.observed, db: dbOld.db, oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false }, decision: 'auto' });
    assert.equal(decision.action, 'hold'); assert.equal(decision.reason, 'PHASE_AHEAD_OR_LAG_TOO_LARGE');
    // Quarantine historical aborted journal; never reuse it.
    const quarantine = `${journalA}-aborted-quarantined`;
    fs.renameSync(journalA, quarantine);
    assert.equal(fs.existsSync(journalA), false); assert.equal(fs.existsSync(quarantine), true);

    // B: actual commit on a separate fresh journal.
    const pb = await persistGenerationIntent({ journalParent: journalB, intent });
    runMove(bin, gen, 'old-to-oldgen');
    await appendGenerationPhase({ journalParent: journalB, instanceId: U(1), nonce: U(9), phase: 'old_moved', authority: pb.authority });
    runMove(bin, gen, 'new-to-root');
    await appendGenerationPhase({ journalParent: journalB, instanceId: U(1), nonce: U(9), phase: 'new_installed', authority: pb.authority });
    db2.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(db2.nonce, db2.mid);
    const tx = new MigrationReceiptTransaction({ db: db2.db, locks: db2.locks });
    const committed = tx.commit({ instanceId: db2.instance.id, migrationId: db2.mid, lockToken: db2.lockToken });
    assert.equal(committed.migrationState, 'switched');
    const dbNew = projectGenerationDbState({ db: db2.db, instanceId: db2.instance.id, migrationId: db2.mid, intentNonce: db2.nonce });
    assert.equal(dbNew.db, 'new_committed');
    const intentB = { schemaVersion: 1, instanceId: db2.instance.id, nonce: db2.nonce, oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: db2.old.receiptId, newReceiptId: db2.newReceiptId, durableIntent: true, intentFsync: true, phase: 'new_installed' };
    const observedB = { ...fsNew, db: dbNew.db, oldReceiptActive: false, newReceiptActive: true, instanceTargetMetadata: true };
    // Before db_committed journal record: phase lag=1, classifier already finalize.
    decision = classifyGenerationSwitch({ schemaVersion: 1, intent: intentB, observed: observedB, decision: 'rollback' });
    assert.equal(decision.action, 'finalize_committed'); assert.equal(decision.publicationAuthorized, false);
    // Record db_committed phase after successful commit; still finalize, not rollback.
    const pbc = await appendGenerationPhase({ journalParent: journalB, instanceId: U(1), nonce: U(9), phase: 'db_committed', authority: pb.authority });
    assert.equal(pbc.seq, 3);
    decision = classifyGenerationSwitch({ schemaVersion: 1, intent: { ...intentB, phase: 'db_committed' }, observed: observedB, decision: 'rollback' });
    assert.equal(decision.action, 'finalize_committed'); assert.equal(decision.publicationAuthorized, false);
    // Explicit runtime guard: committed evidence forbids rollback, and it is not executed.
    assert.throws(() => noRollbackAfterCommit(dbNew, decision), (e) => e.code === 'GENERATION_ROLLBACK_AFTER_COMMIT_FORBIDDEN');
    assert.deepEqual(readTree(path.join(gen, 'root')), { jar: 'NEW-jar', level: 'NEW-level' });
    assert.equal(fs.existsSync(path.join(gen, 'oldgen')), true, 'committed oldgen retained; no rollback executed');
    const phasesB = await readGenerationPhases({ journalParent: journalB, instanceId: U(1), nonce: U(9), authority: pb.authority });
    assert.equal(phasesB.latestPhase, 'db_committed'); assert.equal(phasesB.authorization, false);
    console.log('ROUND68-DB-TX ' + JSON.stringify({ dbPrecommit: 'old', rollbackSafe: true, abortedJournalQuarantined: true, observationHeld: true, dbCommitted: 'new_committed', phaseBeforeFinalize: 'new_installed', phaseAfter: 'db_committed', committedNoRollback: true, rollbackGuard: true, authorization: false }));
  } finally {
    try { db1.db.close(); } catch { /* ignore */ }
    try { db2.db.close(); } catch { /* ignore */ }
    cleanupDir(base);
  }
});
