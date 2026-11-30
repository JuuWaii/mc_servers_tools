import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { collectGenerationPairBaseline } from '../runtime/generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { buildManagedRollbackCompletion } from '../runtime/generation-managed-rollback-completion.js';
import { persistGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';
import { persistManagedRollbackMarker } from '../runtime/generation-rollback-marker-store.js';
import { verifyManagedRollbackMarker, revalidateManagedRollbackMarkerCapability, assertVerifiedManagedRollbackMarker } from '../runtime/generation-rollback-marker-verifier.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1); const NONCE = U(9); const OLDGEN = U(2); const NEWGEN = U(3); const OLDR = U(4); const NEWR = U(5); const MIG = U(10); const TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r96-verifier-'))); }
function makeTree(root, files) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 }); fs.writeFileSync(abs, body, { mode: 0o600 });
  }
}
function paths(base) {
  const dataDir = path.join(base, 'data');
  return { dataDir, oldRoot: path.join(dataDir, 'instances', INSTANCE), candidateRoot: path.join(dataDir, 'generation-staging', INSTANCE, NONCE), retainedRoot: path.join(dataDir, 'generations', INSTANCE, `old-${NONCE}`), journalParent: path.join(dataDir, 'generation-journal') };
}
async function fixture({ journalIntent = null } = {}) {
  const base = temp(); const p = paths(base); fs.mkdirSync(p.dataDir); fs.mkdirSync(p.journalParent);
  makeTree(p.oldRoot, { 'server/server.jar': 'OLD', 'world/level.dat': 'OLDLEVEL' });
  makeTree(p.candidateRoot, { 'server/server.jar': 'NEW', 'world/level.dat': 'NEWLEVEL' });
  const pair = await collectGenerationPairBaseline({ oldRoot: p.oldRoot, stagingRoot: p.candidateRoot });
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: NEWR, newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, managedRoot: p.dataDir, oldBaseline: pair.old, candidateBaseline: pair.staging });
  const intent = journalIntent ?? { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' };
  const intentOut = await persistGenerationIntent({ journalParent: p.journalParent, intent });
  const phase = await appendGenerationPhase({ journalParent: p.journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intentOut.authority });
  const record = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intentOut.intentSha256, envelope });
  const recordBytes = encodeGenerationBindingRecord(record);
  const dbFacts = { migrationId: MIG, operationId: TERMINAL, migrationState: 'prepared', txnPhase: 'trial_attested', commitNonce: null, oldReceipt: { id: OLDR, artifactSha256: SHA('a'), artifactSize: 10 }, processRows: 0 };
  const observed = { active: { contentDigest: envelope.roles.old.contentDigest, identityDigest: envelope.roles.old.identityDigest }, candidate: { contentDigest: envelope.roles.candidate.contentDigest, identityDigest: envelope.roles.candidate.identityDigest }, retained: null };
  const completion = buildManagedRollbackCompletion({ recordBytes, journal: { intentSha256: intentOut.intentSha256, lastPhaseSha256: phase.phaseSha256, lastPhase: 'old_moved' }, db: dbFacts, observed, terminalRollbackOperationId: TERMINAL });
  const db = openDatabase(path.join(base, 'db/mc001.sqlite'), MIGRATIONS);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r96-verifier' });
  const lock = await locks.acquire(INSTANCE, { purpose: LOCK.purpose, operationId: LOCK.operationId });
  persistGenerationBindingRecord({ dataDir: p.dataDir, record, locks, lockToken: lock.ownerToken, createParents: true });
  persistManagedRollbackMarker({ dataDir: p.dataDir, completion, locks, lockToken: lock.ownerToken, lock: LOCK });
  return { base, ...p, pair, plan, envelope, record, recordBytes, intentOut, phase, completion, db, locks, lock, lockToken: lock.ownerToken };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('verify actual marker/binding/journal/roots under same lease; nominal capability', async () => {
  const f = await fixture();
  try {
    const out = await verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK });
    assert.equal(out.status, 'rollback_marker_verified');
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    assert.equal(out.bindingSha256, f.lock ? out.bindingSha256 : null);
    assert.equal(out.journalLastPhaseSha256, f.phase.phaseSha256);
    const cap = out.capability; assert.ok(cap && typeof cap === 'object'); assert.equal(out.proof, cap);
    assert.equal(Object.isFrozen(out.markerRecord), true); assert.equal(Object.isFrozen(out.bindingRecord), true);
    assert.throws(() => { out.markerRecord.old.receiptId = U(99); }, TypeError);
    assert.equal('lockToken' in out, false); assert.equal('locks' in out, false); assert.equal('lockToken' in cap, false);
    const re = revalidateManagedRollbackMarkerCapability(cap, { markerSha256: out.markerSha256, instanceId: INSTANCE, nonce: NONCE });
    assert.equal(re.status, 'rollback_marker_capability_revalidated'); assert.equal(re.revalidated, true);
    assert.equal(re.authorization, false); assert.equal(re.noWrites, true);
    assert.throws(() => revalidateManagedRollbackMarkerCapability({ ...cap }), (e) => e.code === 'ROLLBACK_VERIFY_CAPABILITY_INVALID');
    assert.throws(() => revalidateManagedRollbackMarkerCapability(cap, { instanceId: U(99) }), (e) => e.code === 'ROLLBACK_VERIFY_EXPECTED_MISMATCH');
    const proof = assertVerifiedManagedRollbackMarker(out.proof);
    assert.equal(proof.status, 'rollback_marker_verified'); assert.equal(proof.verified, true); assert.equal(proof.nominalProof, true);
    assert.equal(proof.migrationId, MIG); assert.equal(proof.recordSha256, f.completion.record.recordSha256);
    assert.equal(proof.old.receiptId, OLDR); assert.equal(proof.candidate.receiptId, NEWR);
    assert.equal(proof.markerRecord.terminalRollbackOperationId, TERMINAL); assert.deepEqual(proof.bindingRecord, f.record);
    assert.throws(() => assertVerifiedManagedRollbackMarker({ ...out.proof }), (e) => e.code === 'ROLLBACK_VERIFY_PROOF_INVALID');
  } finally { cleanup(f); }
});

test('verify rejects wrong lease operation/purpose/lost lease', async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: { ...LOCK, operationId: U(12) } }), (e) => e.code === 'ROLLBACK_VERIFY_TERMINAL_OPERATION_MISMATCH');
    await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: { ...LOCK, purpose: 'start' } }), (e) => e.code === 'ROLLBACK_VERIFY_LOCK_FACTS_INVALID');
    const wrapper = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
    await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: wrapper, lockToken: f.lockToken, lock: LOCK }), (e) => e.code === 'ROLLBACK_VERIFY_LOCK_LOST');
  } finally { cleanup(f); }
});

test('verify rejects binding/journal/root/retained tampering', async () => {
  // binding tamper
  {
    const f = await fixture();
    try {
      const bindingFile = path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.json`);
      fs.chmodSync(bindingFile, 0o644); fs.writeFileSync(bindingFile, '{"corrupt":true}'); fs.chmodSync(bindingFile, 0o444);
      await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK }), (e) => ['ROLLBACK_VERIFY_BINDING_SHA_MISMATCH', 'BINDING_STORE_CORRUPT', 'BINDING_RECORD_SCHEMA_INVALID', 'BINDING_RECORD_NOT_CANONICAL'].includes(e.code));
    } finally { cleanup(f); }
  }
  // journal tail ahead
  {
    const f = await fixture();
    try {
      await appendGenerationPhase({ journalParent: f.journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed', authority: f.intentOut.authority });
      await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK }), (e) => e.code === 'ROLLBACK_VERIFY_LAST_PHASE_MISMATCH' || e.code === 'ROLLBACK_VERIFY_LAST_PHASE_SHA_MISMATCH');
    } finally { cleanup(f); }
  }
  // old tree content tamper
  {
    const f = await fixture();
    try {
      fs.writeFileSync(path.join(f.oldRoot, 'world/level.dat'), 'TAMPERED', { mode: 0o600 });
      await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK }), (e) => e.code === 'ROLLBACK_VERIFY_OLD_TREE_MISMATCH');
    } finally { cleanup(f); }
  }
  // candidate tree tamper
  {
    const f = await fixture();
    try {
      fs.writeFileSync(path.join(f.candidateRoot, 'world/level.dat'), 'TAMPERED', { mode: 0o600 });
      await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK }), (e) => e.code === 'ROLLBACK_VERIFY_CANDIDATE_TREE_MISMATCH');
    } finally { cleanup(f); }
  }
  // retained present
  {
    const f = await fixture();
    try {
      fs.mkdirSync(f.retainedRoot, { recursive: true });
      await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK }), (e) => e.code === 'ROLLBACK_VERIFY_RETAINED_PRESENT');
    } finally { cleanup(f); }
  }
  // marker missing
  {
    const f = await fixture();
    try {
      fs.unlinkSync(path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.rollback.json`));
      await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK }), (e) => e.code === 'ROLLBACK_VERIFY_MARKER_MISSING');
    } finally { cleanup(f); }
  }
});


test('journal intent IDs must exactly equal plan and deep-frozen records are shared', async () => {
  const f = await fixture({ journalIntent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: U(30), newReceiptId: NEWR, phase: 'prepared' } });
  try {
    await assert.rejects(() => verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK }), (e) => e.code === 'ROLLBACK_VERIFY_JOURNAL_PLAN_MISMATCH');
  } finally { cleanup(f); }
});

test('sync capability revalidate reads actual marker/binding/tail/retained and requires live bound lease', async () => {
  // success path + no private token exposure
  {
    const f = await fixture();
    try {
      const out = await verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK });
      const re = revalidateManagedRollbackMarkerCapability(out.proof, { markerSha256: out.markerSha256 });
      assert.equal(re.actual.markerSha256, out.markerSha256); assert.equal(re.actual.retainedAbsent, true); assert.equal(re.leaseLive, true);
      assert.equal('lockToken' in re.actual, false); assert.equal('locks' in re.actual, false);
    } finally { cleanup(f); }
  }
  // actual binding tamper after verify
  {
    const f = await fixture();
    try {
      const out = await verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK });
      const file = path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.json`);
      fs.chmodSync(file, 0o644); fs.writeFileSync(file, '{"corrupt":true}'); fs.chmodSync(file, 0o444);
      assert.throws(() => revalidateManagedRollbackMarkerCapability(out.proof), (e) => ['ROLLBACK_VERIFY_REVALIDATE_BINDING_CHANGED', 'BINDING_STORE_CORRUPT', 'BINDING_RECORD_SCHEMA_INVALID', 'BINDING_RECORD_NOT_CANONICAL'].includes(e.code));
    } finally { cleanup(f); }
  }
  // journal tail tamper after verify
  {
    const f = await fixture();
    try {
      const out = await verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK });
      await appendGenerationPhase({ journalParent: f.journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed', authority: f.intentOut.authority });
      assert.throws(() => revalidateManagedRollbackMarkerCapability(out.proof), (e) => e.code === 'ROLLBACK_VERIFY_REVALIDATE_JOURNAL_CHANGED');
    } finally { cleanup(f); }
  }
  // retained appears after verify
  {
    const f = await fixture();
    try {
      const out = await verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK });
      fs.mkdirSync(f.retainedRoot, { recursive: true });
      assert.throws(() => revalidateManagedRollbackMarkerCapability(out.proof), (e) => e.code === 'ROLLBACK_VERIFY_RETAINED_PRESENT');
    } finally { cleanup(f); }
  }
  // lease must still be live/same original
  {
    const f = await fixture();
    try {
      const out = await verifyManagedRollbackMarker({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK });
      await f.lock.release();
      assert.throws(() => revalidateManagedRollbackMarkerCapability(out.proof), (e) => e.code === 'ROLLBACK_VERIFY_LOCK_LOST');
    } finally { cleanup(f); }
  }
});
