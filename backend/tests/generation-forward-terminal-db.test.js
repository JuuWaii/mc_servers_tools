import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { buildGenerationForwardEvidence, encodeGenerationForwardEvidence } from '../runtime/generation-forward-evidence-codec.js';
import { verifyManagedForwardTerminalDb } from '../runtime/generation-forward-terminal-db.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1), NONCE = U(9), OLDGEN = U(2), NEWGEN = U(3), OLDR = U(4), NEWR = U(5), MIG = U(10), OP = U(11), JB = U(12), RJ = U(13);
const LOCK = Object.freeze({ operationId: OP, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r101-terminal-'))); }
function baseline(rootRel, size, hash, ino) { const entries = [{ rel: 'server/server.jar', type: 'file', size, sha256: hash, dev: 1, ino, mode: 0o100644, nlink: 1, mtimeMs: 1, ctimeMs: 1 }]; return { schemaVersion: 1, kind: 'generation-tree-rollback-baseline', entries, fileCount: 1, dirCount: 0, totalBytes: size, rootIdentity: { dev: 1, ino, mode: 0o40755, nlink: 2, mtimeMs: 1, ctimeMs: 1 }, rootRealpath: `/data/${rootRel}`, digest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, entries })).digest('hex') }; }
async function fixture({ withDbPhase = true, withEvidence = true } = {}) {
  const base = temp(); const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal'); fs.mkdirSync(dataDir); fs.mkdirSync(journalParent);
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: NEWR, newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, oldBaseline: baseline(`instances/${INSTANCE}`, 10, SHA('a'), 100), candidateBaseline: baseline(`generation-staging/${INSTANCE}/${NONCE}`, 20, SHA('b'), 101) });
  const intent = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' } });
  const p1 = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intent.authority });
  const p2 = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed', authority: intent.authority });
  const newInstalledTail = p2.phaseSha256;
  let tailSha = newInstalledTail;
  if (withDbPhase) { const p3 = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'db_committed', authority: intent.authority }); tailSha = p3.phaseSha256; }
  const binding = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intent.intentSha256, envelope });
  const bindingBytes = encodeGenerationBindingRecord(binding); const bindingSha256 = createHash('sha256').update(bindingBytes).digest('hex');
  const bindDir = path.join(dataDir, 'generation-bindings', INSTANCE); fs.mkdirSync(bindDir, { recursive: true, mode: 0o700 });
  const bindPath = path.join(bindDir, `${NONCE}.json`); fs.writeFileSync(bindPath, bindingBytes, { mode: 0o444 });
  fs.chmodSync(bindPath, 0o444);
  const db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), MIGRATIONS); const now = Date.now(); const root = path.join(dataDir, 'instances', INSTANCE); fs.mkdirSync(root, { recursive: true });
  const javaFile = path.join(base, 'java-bin'); const javaBytes = Buffer.alloc(16); javaBytes.writeUInt32LE(0xfeedfacf, 0); javaBytes.writeUInt32LE(0x0100000c, 4); fs.writeFileSync(javaFile, javaBytes, { mode: 0o755 }); const executableSha256 = createHash('sha256').update(javaBytes).digest('hex');
  db.prepare(`INSERT INTO runtime_java (id,kind,vendor,version_text,major,arch,abs_path,real_path,sha256,state,pinned_by_user,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(RJ, 'managed', 'Eclipse Adoptium', '21.0.4', 21, 'arm64', javaFile, javaFile, SHA('c'), 'active', 1, now, now);
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,core_version,root_dir,state,java_binding_id,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(INSTANCE, 'r101', '1.21.5', 'paper', '1.21.5', root, 'stopped', null, now, now);
  db.prepare(`INSERT INTO instance_java_binding (id,instance_id,runtime_id,resolved_abs_path,resolved_vendor,resolved_version,resolved_arch,resolved_at_ms,activated_at_ms,retired_at_ms,checksum) VALUES (?,?,?,?,?,?,?,?,?,NULL,?)`).run(JB, INSTANCE, RJ, javaFile, 'Eclipse Adoptium', '21.0.4', 'arm64', now, now, SHA('c'));
  db.prepare('UPDATE instance SET java_binding_id=? WHERE id=?').run(JB, INSTANCE);
  db.prepare(`INSERT INTO instance_migration (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, INSTANCE, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'switched', '/x', null, '{}', now, now);
  db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(OLDR, INSTANCE, 1, 'paper', 'paper', '1.21.4', SHA('a'), 10, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/old/server.jar', 'r101-fixture', 'superseded', null, now, now);
  db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(NEWR, INSTANCE, 1, 'paper', 'paper', '1.21.5', SHA('b'), 20, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/new/server.jar', 'r101-fixture', 'active', MIG, now);
  db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,java_runtime_id,java_snapshot_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(MIG, 'receipt_committed', 'paper', 'paper', '1.21.5', SHA('b'), 20, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), OLDR, NEWR, OP, NONCE, RJ, '{}', now, now);
  if (withEvidence) {
    const evidence = encodeGenerationForwardEvidence(buildGenerationForwardEvidence({ instanceId: INSTANCE, migrationId: MIG, nonce: NONCE, originalOperationId: OP, bindingSha256, phaseTailSha256: newInstalledTail, observedContentDigest: envelope.roles.candidate.contentDigest, java: { executableSha256, javaBindingId: JB, runtimeId: RJ } }));
    db.prepare('INSERT INTO instance_migration_forward_evidence (migration_id,payload_json,payload_sha256) VALUES (?,?,?)').run(MIG, evidence.text, evidence.digest);
  }
  const java = { bindingId: JB, runtimeId: RJ, major: 21, version: '21.0.4', vendor: 'Eclipse Adoptium', arch: 'arm64' };
  return { base, dataDir, db, binding, java, javaFile, executableSha256, instanceId: INSTANCE, nonce: NONCE, migrationId: MIG, tailSha, newInstalledTail, bindingSha256, now };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }
function call(f, over = {}) { return verifyManagedForwardTerminalDb({ dataDir: f.dataDir, instanceId: f.instanceId, nonce: f.nonce, java: f.java, expectedPhaseTailSha256: f.tailSha, ...over }); }

test('Round101 cold forward final state: db_committed verified; new_installed only phase-lag hold', async () => {
  const f = await fixture({ withDbPhase: true });
  try {
    const mtime = fs.lstatSync(path.join(f.dataDir, 'data/mc001.sqlite')).mtimeMs;
    const out = await call(f);
    assert.equal(out.status, 'forward_terminal_db_verified'); assert.equal(out.terminal, true); assert.equal(out.matched, true); assert.equal(out.persisted, true); assert.equal(out.phase, 'db_committed'); assert.equal(out.lag, 0);
    assert.equal(out.db.commitNonce, NONCE); assert.equal(out.db.operationId, OP); assert.equal(out.db.oldStatus, 'superseded'); assert.equal(out.db.newStatus, 'active'); assert.equal(out.db.finalizedAtMs, f.now);
    assert.equal(out.startupAuthorized, false); assert.equal(out.startAuthorized, false); assert.equal(out.java.major, 21); assert.equal(out.dbOnly, true); assert.equal(out.unteachable, true); assert.equal(out.sanitizedObservationOnly, true); assert.equal(out.journal.phaseTailSha256, f.tailSha);
    assert.equal(fs.lstatSync(path.join(f.dataDir, 'data/mc001.sqlite')).mtimeMs, mtime);
    const lag = await fixture({ withDbPhase: false });
    try {
      const hold = await call(lag);
      assert.equal(hold.status, 'forward_committed_phase_lag_hold'); assert.equal(hold.terminal, false); assert.equal(hold.phase, 'new_installed'); assert.equal(hold.lag, 1); assert.equal(hold.startupAuthorized, false); assert.equal(hold.matched, false); assert.equal(hold.persisted, false);
    } finally { cleanup(lag); }
    console.log('ROUND101-FORWARD-TERMINAL ' + JSON.stringify({ terminal: true, phaseLagHold: true, javaPinned: true, noWrites: true }));
  } finally { cleanup(f); }
});

test('Round101 cold forward final state fail-closed on phase/old/new/target/nonce/operation/java/timestamp', async () => {
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare('UPDATE instance_migration_txn SET commit_nonce=? WHERE migration_id=?').run(U(99), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_TXN_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare('UPDATE instance_migration_txn SET operation_id=? WHERE migration_id=?').run(U(99), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_TXN_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare("UPDATE instance_core_receipt SET status='superseded' WHERE id=?").run(NEWR); f.db.prepare("UPDATE instance_core_receipt SET status='active' WHERE id=?").run(OLDR); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_OLD_NOT_SUPERSEDED' || e.code === 'FORWARD_TERMINAL_NEW_NOT_SOLE_ACTIVE'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare('UPDATE instance SET mc_version=? WHERE id=?').run('1.21.4', f.instanceId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_INSTANCE_METADATA_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare('UPDATE instance_migration_txn SET updated_at_ms=? WHERE migration_id=?').run(f.now + 1, f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_FINALIZED_TIMESTAMP_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { await assert.rejects(() => call(f, { java: { ...f.java, major: 17 } }), (e) => e.code === 'JAVA_PREFLIGHT_UNVERIFIED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare("UPDATE instance SET loader='fabric' WHERE id=?").run(f.instanceId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_LOADER_PRESENT'); } finally { cleanup(f); }
  }
});


test('Round101 QA expected tail/actual binding/Java path+checksum', async () => {
  {
    const f = await fixture({ withDbPhase: true });
    try { await assert.rejects(() => call(f, { expectedPhaseTailSha256: SHA('e') }), (e) => e.code === 'FORWARD_TERMINAL_PHASE_TAIL_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { await assert.rejects(() => call(f, { expectedPhaseTailSha256: undefined }), (e) => e.code === 'FORWARD_TERMINAL_PHASE_TAIL_REQUIRED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { await assert.rejects(() => call(f, { binding: { ...f.binding, intentSha256: SHA('e') } }), (e) => ['FORWARD_TERMINAL_BINDING_INVALID', 'FORWARD_TERMINAL_BINDING_MISMATCH'].includes(e.code)); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare('UPDATE instance_java_binding SET checksum=? WHERE id=?').run(SHA('k'), JB); await assert.rejects(() => call(f), (e) => e.code === 'JAVA_PREFLIGHT_UNVERIFIED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare('UPDATE instance_java_binding SET resolved_abs_path=? WHERE id=?').run('/tmp/other', JB); await assert.rejects(() => call(f), (e) => e.code === 'JAVA_PREFLIGHT_UNVERIFIED'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true });
    try { f.db.prepare('UPDATE instance SET java_binding_id=NULL WHERE id=?').run(f.instanceId); await assert.rejects(() => call(f), (e) => e.code === 'JAVA_PREFLIGHT_UNVERIFIED'); } finally { cleanup(f); }
  }
});


test('Round102 evidence read: missing => diagnostic only; sha/content/tail mismatch reject', async () => {
  {
    const f = await fixture({ withDbPhase: true, withEvidence: false });
    try {
      const out = await call(f);
      assert.equal(out.status, 'forward_terminal_db_diagnostic_only'); assert.equal(out.terminal, false); assert.equal(out.diagnostic, true); assert.equal(out.matched, false); assert.equal(out.persisted, false); assert.equal(out.forwardEvidence.status, 'missing');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true, withEvidence: true });
    try { f.db.prepare('UPDATE instance_migration_forward_evidence SET payload_sha256=? WHERE migration_id=?').run(SHA('e'), f.migrationId); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_EVIDENCE_SHA_MISMATCH' || e.code === 'FORWARD_EVIDENCE_EXPECTED_MISMATCH'); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true, withEvidence: true });
    try {
      const ev = encodeGenerationForwardEvidence(buildGenerationForwardEvidence({ instanceId: INSTANCE, migrationId: MIG, nonce: NONCE, originalOperationId: OP, bindingSha256: f.bindingSha256, phaseTailSha256: f.newInstalledTail, observedContentDigest: SHA('e'), java: { executableSha256: f.executableSha256, javaBindingId: JB, runtimeId: RJ } }));
      f.db.prepare('UPDATE instance_migration_forward_evidence SET payload_json=?,payload_sha256=? WHERE migration_id=?').run(ev.text, ev.digest, f.migrationId);
      await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_EVIDENCE_EXPECTED_MISMATCH');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true, withEvidence: true });
    try {
      const ev = encodeGenerationForwardEvidence(buildGenerationForwardEvidence({ instanceId: INSTANCE, migrationId: MIG, nonce: NONCE, originalOperationId: U(99), bindingSha256: f.bindingSha256, phaseTailSha256: f.newInstalledTail, observedContentDigest: f.binding.envelope.roles.candidate.contentDigest, java: { executableSha256: f.executableSha256, javaBindingId: JB, runtimeId: RJ } }));
      f.db.prepare('UPDATE instance_migration_forward_evidence SET payload_json=?,payload_sha256=? WHERE migration_id=?').run(ev.text, ev.digest, f.migrationId);
      await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_EVIDENCE_EXPECTED_MISMATCH');
    } finally { cleanup(f); }
  }
});


test('Round102 Java executable hash: scanner false reports bool false; hash mismatch rejects', async () => {
  {
    const f = await fixture({ withDbPhase: true, withEvidence: true });
    try { fs.rmSync(f.javaFile); const out = await call(f); assert.equal(out.java.executableHashVerified, false); assert.equal(out.java.executableHashClaimed, false); assert.equal(out.java.executableDigest, null); } finally { cleanup(f); }
  }
  {
    const f = await fixture({ withDbPhase: true, withEvidence: true });
    try { fs.appendFileSync(f.javaFile, Buffer.from([1])); await assert.rejects(() => call(f), (e) => e.code === 'FORWARD_TERMINAL_EVIDENCE_JAVA_HASH_MISMATCH'); } finally { cleanup(f); }
  }
});
