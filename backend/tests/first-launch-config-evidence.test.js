import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { buildGenerationForwardEvidence, encodeGenerationForwardEvidence } from '../runtime/generation-forward-evidence-codec.js';
import { buildFirstLaunchConfigEvidence, encodeFirstLaunchConfigEvidence, decodeFirstLaunchConfigEvidence } from '../runtime/first-launch-config-evidence-codec.js';
import { persistFirstLaunchConfigEvidence, readFirstLaunchConfigEvidence } from '../runtime/first-launch-config-evidence-store.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => createHash('sha256').update(x).digest('hex');
const INSTANCE = U(1), MIG = U(2), NONCE = U(3), OP = U(4), EVID = U(5), JB = U(6), RJ = U(7);

async function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r112-config-')));
  const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal');
  fs.mkdirSync(journalParent, { recursive: true }); const root = path.join(dataDir, 'instances', INSTANCE); fs.mkdirSync(root, { recursive: true });
  const db = openDatabase(path.join(dataDir, 'data', 'mc001.sqlite'), MIGRATIONS); const now = Date.now();
  const intent = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: U(10), newGenerationId: U(11), oldReceiptId: U(12), newReceiptId: U(13), phase: 'prepared' } });
  await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intent.authority });
  const p2 = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed', authority: intent.authority });
  const p3 = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'db_committed', authority: intent.authority });
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,core_version,root_dir,state,java_binding_id,server_port,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(INSTANCE, 'r112', '1.21.4', 'purpur', '1.21.4-2416', root, 'stopped', null, 25580, now, now);
  db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, INSTANCE, '1.21.4', 'paper', '1.21.4-232', '1.21.4', 'purpur', '1.21.4-2416', 'switched', root, null, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,java_runtime_id,java_snapshot_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, 'receipt_committed', 'purpur', 'purpur', '1.21.4', SHA('b'), 20, 'https://api.purpurmc.org/v2/purpur/1.21.4/2416/download', SHA('b'), U(12), U(13), OP, NONCE, RJ, '{}', now, now);
  const fwd = encodeGenerationForwardEvidence(buildGenerationForwardEvidence({ instanceId: INSTANCE, migrationId: MIG, nonce: NONCE, originalOperationId: OP, bindingSha256: SHA('binding'), phaseTailSha256: p2.phaseSha256, observedContentDigest: SHA('content'), java: { executableSha256: SHA('java'), javaBindingId: JB, runtimeId: RJ } }));
  db.prepare('INSERT INTO instance_migration_forward_evidence (migration_id,payload_json,payload_sha256) VALUES (?,?,?)').run(MIG, fwd.text, fwd.digest);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: `r112-${process.pid}` }); const lock = await locks.acquire(INSTANCE, { purpose: 'core-write', operationId: OP });
  const rootSt = fs.lstatSync(root);
  const evidence = buildFirstLaunchConfigEvidence({ evidenceId: EVID, instanceId: INSTANCE, migrationId: MIG, nonce: NONCE, originalOperationId: OP, forwardEvidenceSha256: fwd.digest, phaseTailSha256: p3.phaseSha256, sourceConfigSha256: SHA('source'), sourceConfigSize: 10, trialConfigSha256: SHA('trial'), trialConfigSize: 20, targetConfigSha256: SHA('target'), targetConfigSize: 30, nonConfigDigest: SHA('tree'), root: { dev: rootSt.dev, ino: rootSt.ino, mode: rootSt.mode }, files: { count: 3, totalBytes: 100 }, createdAtMs: now });
  return { base, dataDir, db, locks, lock, evidence, now, root, instance: INSTANCE, migration: MIG, nonce: NONCE, op: OP };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('R112 codec: canonical immutable evidence, sizes, placeholder private observation', () => {
  const f = { base: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r112-codec-'))) };
  try {
    const rec = buildFirstLaunchConfigEvidence({ evidenceId: EVID, instanceId: INSTANCE, migrationId: MIG, nonce: NONCE, originalOperationId: OP, forwardEvidenceSha256: SHA('f'), phaseTailSha256: SHA('p'), sourceConfigSha256: SHA('s'), sourceConfigSize: 1, trialConfigSha256: SHA('t'), trialConfigSize: 2, targetConfigSha256: SHA('u'), targetConfigSize: 3, nonConfigDigest: SHA('n'), root: { dev: 1, ino: 2, mode: 0o40755 }, files: { count: 1, totalBytes: 1 }, createdAtMs: 1 });
    assert.equal(rec.observationKind, 'private-caller-sealed-placeholder'); assert.equal(rec.configs.sourceSize, 1);
    const enc = encodeFirstLaunchConfigEvidence(rec); const dec = decodeFirstLaunchConfigEvidence(enc.text, { expectedTargetConfigSize: 3, expectedTrialConfigSize: 2, expectedSourceConfigSize: 1 });
    assert.equal(dec.digest, enc.digest); assert.equal(dec.privateObservation, true); assert.equal(dec.placeholder, true); assert.equal(dec.authorization, false);
    assert.throws(() => decodeFirstLaunchConfigEvidence(enc.text, { expectedTargetConfigSize: 4 }), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_EXPECTED_MISMATCH');
    const bad = JSON.parse(enc.text); bad.configs.targetSize = 0; assert.throws(() => decodeFirstLaunchConfigEvidence(JSON.stringify(bad)), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID');
    const noncanonical = JSON.stringify(JSON.parse(enc.text), null, 2); assert.throws(() => decodeFirstLaunchConfigEvidence(noncanonical), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_NOT_CANONICAL');
    assert.equal(Object.keys(rec).includes('path'), false);
  } finally { fs.rmSync(f.base, { recursive: true, force: true }); }
});

test('R112 store: same real lease/stopped/txn/forward digest/db_committed tail; immutable and no file mutation', async () => {
  const f = await fixture();
  try {
    const rootFile = path.join(f.dataDir, 'instances', f.instance, 'server.properties'); fs.writeFileSync(rootFile, 'server-port=25580\n');     const before = fs.readFileSync(rootFile, 'utf8'); const beforeSt = fs.lstatSync(rootFile);
    const out = await persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: f.evidence, locks: f.locks, lockToken: f.lock.ownerToken });
    assert.equal(out.status, 'first_launch_config_evidence_persisted'); assert.equal(out.inserted, true); assert.equal(out.privateObservation, true);
    assert.equal(fs.readFileSync(rootFile, 'utf8'), before); assert.equal(fs.lstatSync(rootFile).ino, beforeSt.ino);
    const read = readFirstLaunchConfigEvidence({ db: f.db, migrationId: f.migration });
    assert.equal(read.record.configs.targetSize, 30); assert.equal(read.record.configs.trialSize, 20); assert.equal(read.placeholder, true); assert.equal(read.authorization, false);
    assert.equal(read.payloadSha256, out.payloadSha256);
    assert.throws(() => f.db.prepare('UPDATE instance_migration_first_launch_config_evidence SET payload_sha256=? WHERE migration_id=?').run(SHA('x'), f.migration), /immutable/);
    assert.throws(() => f.db.prepare('DELETE FROM instance_migration_first_launch_config_evidence WHERE migration_id=?').run(f.migration), /immutable/);
    const again = await persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: f.evidence, locks: f.locks, lockToken: f.lock.ownerToken });
    assert.equal(again.status, 'first_launch_config_evidence_already_persisted');
    const alt = buildFirstLaunchConfigEvidence({ evidenceId: U(99), instanceId: f.instance, migrationId: f.migration, nonce: f.nonce, originalOperationId: f.op, forwardEvidenceSha256: f.evidence.forwardEvidenceSha256, phaseTailSha256: f.evidence.journal.phaseTailSha256, sourceConfigSha256: f.evidence.configs.sourceSha256, sourceConfigSize: f.evidence.configs.sourceSize, trialConfigSha256: f.evidence.configs.trialSha256, trialConfigSize: f.evidence.configs.trialSize, targetConfigSha256: f.evidence.configs.targetSha256, targetConfigSize: f.evidence.configs.targetSize, nonConfigDigest: f.evidence.nonConfigDigest, root: f.evidence.root, files: f.evidence.files, createdAtMs: f.now + 1 });
    await assert.rejects(() => persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: alt, locks: f.locks, lockToken: f.lock.ownerToken }), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_IMMUTABLE');
  } finally { cleanup(f); }
});

test('R112 store negative: wrong lease/tail/forward digest/state/root fail closed', async () => {
  {
    const f = await fixture();
    try { await f.lock.release(); await assert.rejects(() => persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: f.evidence, locks: f.locks, lockToken: f.lock.ownerToken }), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LEASE_LOST' || e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LEASE_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { const bad = { ...f.evidence, journal: { ...f.evidence.journal, phaseTailSha256: SHA('x') } }; await assert.rejects(() => persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: bad, locks: f.locks, lockToken: f.lock.ownerToken }), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PHASE_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { const bad = { ...f.evidence, forwardEvidenceSha256: SHA('x') }; await assert.rejects(() => persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: bad, locks: f.locks, lockToken: f.lock.ownerToken }), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_FORWARD_DIGEST_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(f.instance); await assert.rejects(() => persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: f.evidence, locks: f.locks, lockToken: f.lock.ownerToken }), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_INSTANCE_NOT_STOPPED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try { f.db.prepare("UPDATE instance SET root_dir=? WHERE id=?").run(path.join(f.base, 'other'), f.instance); await assert.rejects(() => persistFirstLaunchConfigEvidence({ db: f.db, dataDir: f.dataDir, evidence: f.evidence, locks: f.locks, lockToken: f.lock.ownerToken }), (e) => e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_ROOT_MISMATCH' || e.code === 'FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PATH_INVALID'); } finally { cleanup(f); }
  }
});
