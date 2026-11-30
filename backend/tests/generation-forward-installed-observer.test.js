import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {createHash} from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { collectGenerationTreeBaseline } from '../runtime/generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { persistGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';
import { observeForwardInstalled, assertObservedForwardInstalled, revalidateObservedForwardInstalled } from '../runtime/generation-forward-installed-observer.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1); const NONCE = U(9); const OLDGEN = U(2); const NEWGEN = U(3); const OLDR = U(4); const NEWR = U(5); const MIG = U(10); const TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r98-forward-'))); }
function makeTree(root, files) { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); for (const [rel, body] of Object.entries(files)) { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, body, { mode: 0o600 }); } }
function synth(baseline, rootRealpath) { return { ...baseline, rootRealpath }; }
async function fixture({ appendNewInstalled = true } = {}) {
  const base = temp(); const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal');
  fs.mkdirSync(dataDir); fs.mkdirSync(journalParent);
  const activeRoot = path.join(dataDir, 'instances', INSTANCE);
  const retainedRoot = path.join(dataDir, 'generations', INSTANCE, `old-${NONCE}`);
  const stagingRoot = path.join(dataDir, 'generation-staging', INSTANCE, NONCE);
  makeTree(activeRoot, { 'server/server.jar': 'NEW', 'world/level.dat': 'NEWLEVEL' });
  makeTree(retainedRoot, { 'server/server.jar': 'OLD', 'world/level.dat': 'OLDLEVEL' });
  const active = await collectGenerationTreeBaseline({ root: activeRoot, label: 'active' });
  const retained = await collectGenerationTreeBaseline({ root: retainedRoot, label: 'retained' });
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: createHash('sha256').update('OLD').digest('hex'), oldArtifactSize: 3, newReceiptId: NEWR, newArtifactSha256: createHash('sha256').update('NEW').digest('hex'), newArtifactSize: 3, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, managedRoot: dataDir,
    oldBaseline: synth(retained, path.join(dataDir, 'instances', INSTANCE)),
    candidateBaseline: synth(active, stagingRoot) });
  const intentOut = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' } });
  await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intentOut.authority });
  const phase = appendNewInstalled ? await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed', authority: intentOut.authority }) : null;
  const record = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intentOut.intentSha256, envelope });
  const db = openDatabase(path.join(base, 'db/mc001.sqlite'), MIGRATIONS); const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r98-forward' });
  const lock = await locks.acquire(INSTANCE, { purpose: LOCK.purpose, operationId: LOCK.operationId });
  persistGenerationBindingRecord({ dataDir, record, locks, lockToken: lock.ownerToken, createParents: true });
  return { base, dataDir, activeRoot, retainedRoot, stagingRoot, journalParent, active, retained, record, intentOut, phase, db, locks, lock, lockToken: lock.ownerToken };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('observe forward new_installed actual active/retained/staging + journal + lease; optional nominal proof', async () => {
  const f = await fixture();
  try {
    const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority:f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
    assert.equal(out.status, 'forward_installed_observed'); assert.equal(out.matched, true); assert.equal(out.phase, 'new_installed');
    assert.equal(out.stagingAbsent, true); assert.equal(out.noJvmStart, true); assert.equal(out.noDbWrites, true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    assert.equal(out.active.contentDigest,f.record.envelope.roles.candidate.contentDigest);
    assert.equal(out.retained.identityDigest,f.record.envelope.roles.old.identityDigest);
    await assert.rejects(()=>observeForwardInstalled({dataDir:f.dataDir,instanceId:INSTANCE,nonce:NONCE,locks:f.locks,lockToken:f.lockToken,lock:LOCK}),e=>e.code==='FORWARD_INSTALLED_PROOF_EVIDENCE_REQUIRED');
    assert.ok(out.proof);
    const proof = assertObservedForwardInstalled(out.proof);
    assert.equal(proof.verified, true); assert.equal(proof.phase, 'new_installed'); assert.equal(proof.stagingAbsent, true);
    assert.throws(() => assertObservedForwardInstalled({ ...out.proof }), (e) => e.code === 'FORWARD_INSTALLED_PROOF_INVALID');
    const re = revalidateObservedForwardInstalled(out.proof, { phaseTailSha256: f.phase.phaseSha256, stagingAbsent: true });
    assert.equal(re.status, 'forward_installed_capability_revalidated'); assert.equal(re.leaseLive, true); assert.equal(re.actual.stagingAbsent, true);
    assert.equal(JSON.stringify(re).includes('lockToken'), false); assert.equal('lockToken' in re, false);
    const noProof = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, issueProof: false });
    assert.equal(noProof.matched, true); assert.equal(Object.hasOwn(noProof, 'proof'), false);
  } finally { cleanup(f); }
});

test('observe forward rejects phase/lease/tree/staging mismatches', async () => {
  // phase missing new_installed
  {
    const f = await fixture({ appendNewInstalled: false });
    try {
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK,issueProof:false }), (e) => e.code === 'FORWARD_INSTALLED_PHASE_MISMATCH');
    } finally { cleanup(f); }
  }
  // expected tail mismatch
  {
    const f = await fixture();
    try {
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK,issueProof:false, expectedPhaseTailSha256: SHA('f') }), (e) => e.code === 'FORWARD_INSTALLED_PHASE_TAIL_MISMATCH');
    } finally { cleanup(f); }
  }
  // active tree tamper
  {
    const f = await fixture();
    try {
      fs.writeFileSync(path.join(f.activeRoot, 'world/level.dat'), 'TAMPERED', { mode: 0o600 });
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK,issueProof:false }), (e) => e.code === 'FORWARD_INSTALLED_ACTIVE_TREE_MISMATCH');
    } finally { cleanup(f); }
  }
  // retained tree tamper
  {
    const f = await fixture();
    try {
      fs.writeFileSync(path.join(f.retainedRoot, 'world/level.dat'), 'TAMPERED', { mode: 0o600 });
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK,issueProof:false }), (e) => e.code === 'FORWARD_INSTALLED_RETAINED_TREE_MISMATCH');
    } finally { cleanup(f); }
  }
  // staging present
  {
    const f = await fixture();
    try {
      fs.mkdirSync(f.stagingRoot, { recursive: true });
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK,issueProof:false }), (e) => e.code === 'FORWARD_INSTALLED_STAGING_PRESENT');
    } finally { cleanup(f); }
  }
  // wrong lease operation/purpose/lost
  {
    const f = await fixture();
    try {
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, issueProof:false, lock: { ...LOCK, operationId: U(12) } }), (e) => e.code === 'FORWARD_INSTALLED_LOCK_PLAN_MISMATCH');
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, issueProof:false, lock: { ...LOCK, purpose: 'start' } }), (e) => e.code === 'FORWARD_INSTALLED_LOCK_FACTS_INVALID');
      const wrapper = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
      await assert.rejects(() => observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: wrapper, lockToken: f.lockToken, lock: LOCK,issueProof:false }), (e) => e.code === 'FORWARD_INSTALLED_LOCK_LOST');
    } finally { cleanup(f); }
  }
});


test('sync forward capability revalidation is pre/post-DB safe: actual lease/binding/journal/meta/staging', async () => {
  // success twice (before/after simulated DB write boundary)
  {
    const f = await fixture();
    try {
      const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority: f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
      assert.equal(revalidateObservedForwardInstalled(out.proof).actual.stagingAbsent, true);
      assert.equal(revalidateObservedForwardInstalled(out.proof, null, { locks: f.locks, lockToken: f.lockToken }).actual.stagingAbsent, true);
      assert.throws(() => revalidateObservedForwardInstalled(out.proof, null, { locks: {}, lockToken: f.lockToken }), (e) => e.code === 'FORWARD_INSTALLED_LEASE_REFERENCE_MISMATCH');
      assert.throws(() => revalidateObservedForwardInstalled(out.proof, null, { locks: f.locks, lockToken: 'wrong' }), (e) => e.code === 'FORWARD_INSTALLED_LEASE_REFERENCE_MISMATCH');
      assert.equal(revalidateObservedForwardInstalled(out.proof).actual.stagingAbsent, true);
    } finally { cleanup(f); }
  }
  // binding tamper
  {
    const f = await fixture();
    try {
      const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority: f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
      const file = path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.json`);
      fs.chmodSync(file, 0o644); fs.writeFileSync(file, '{"corrupt":true}'); fs.chmodSync(file, 0o444);
      assert.throws(() => revalidateObservedForwardInstalled(out.proof), (e) => ['FORWARD_INSTALLED_REVALIDATE_BINDING_CHANGED', 'BINDING_STORE_CORRUPT', 'BINDING_RECORD_SCHEMA_INVALID', 'BINDING_RECORD_NOT_CANONICAL'].includes(e.code));
    } finally { cleanup(f); }
  }
  // journal advances beyond new_installed
  {
    const f = await fixture();
    try {
      const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority: f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
      await appendGenerationPhase({ journalParent: f.journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'db_committed', authority: f.intentOut.authority });
      assert.throws(() => revalidateObservedForwardInstalled(out.proof), (e) => e.code === 'FORWARD_INSTALLED_REVALIDATE_JOURNAL_CHANGED');
    } finally { cleanup(f); }
  }
  // active/retained metadata + staging absent
  {
    const f = await fixture();
    try {
      const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority: f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
      fs.writeFileSync(path.join(f.activeRoot, 'extra.txt'), 'x', { mode: 0o600 });
      assert.throws(() => revalidateObservedForwardInstalled(out.proof), (e) => e.code === 'FORWARD_INSTALLED_REVALIDATE_ACTIVE_META_MISMATCH');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority: f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
      fs.mkdirSync(f.stagingRoot, { recursive: true });
      assert.throws(() => revalidateObservedForwardInstalled(out.proof), (e) => e.code === 'FORWARD_INSTALLED_STAGING_PRESENT');
    } finally { cleanup(f); }
  }
  // lease must remain the same live original
  {
    const f = await fixture();
    try {
      const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority: f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
      await f.lock.release();
      assert.throws(() => revalidateObservedForwardInstalled(out.proof), (e) => e.code === 'FORWARD_INSTALLED_LOCK_LOST');
    } finally { cleanup(f); }
  }
});


test('R100 per-entry identity catches same-size overwrite with unchanged counts', async () => {
  const f = await fixture();
  try {
    const out = await observeForwardInstalled({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, locks: f.locks, lockToken: f.lockToken, lock: LOCK, authority: f.intentOut.authority, expectedPhaseTailSha256: f.phase.phaseSha256 });
    const target = path.join(f.activeRoot, 'server/server.jar');
    const before = fs.readFileSync(target);
    fs.writeFileSync(target, Buffer.from(before.toString().replace('NEW', 'XYZ')), { mode: 0o600 });
    const after = fs.readFileSync(target);
    assert.equal(after.length, before.length, 'same size');
    assert.throws(() => revalidateObservedForwardInstalled(out.proof), (e) => e.code === 'FORWARD_INSTALLED_REVALIDATE_ACTIVE_META_MISMATCH');
  } finally { cleanup(f); }
});
