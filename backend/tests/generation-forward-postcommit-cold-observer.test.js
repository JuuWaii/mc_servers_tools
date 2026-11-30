import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { collectGenerationTreeBaseline } from '../runtime/generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { persistGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';
import { observeColdForwardPostcommit } from '../runtime/generation-forward-postcommit-cold-observer.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1); const NONCE = U(9); const OLDGEN = U(2); const NEWGEN = U(3); const OLDR = U(4); const NEWR = U(5); const MIG = U(10); const TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r101-postcommit-'))); }
function makeTree(root, files) { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); for (const [rel, body] of Object.entries(files)) { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, body, { mode: 0o600 }); } }
function synth(baseline, rootRealpath) { return { ...baseline, rootRealpath }; }
async function fixture({ phases = ['old_moved', 'new_installed', 'db_committed'] } = {}) {
  const base = temp(); const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal');
  fs.mkdirSync(dataDir); fs.mkdirSync(journalParent);
  const activeRoot = path.join(dataDir, 'instances', INSTANCE);
  const retainedRoot = path.join(dataDir, 'generations', INSTANCE, `old-${NONCE}`);
  const stagingRoot = path.join(dataDir, 'generation-staging', INSTANCE, NONCE);
  makeTree(activeRoot, { 'server/server.jar': 'NEW', 'world/level.dat': 'NEWLEVEL' });
  makeTree(retainedRoot, { 'server/server.jar': 'OLD', 'world/level.dat': 'OLDLEVEL' });
  const active = await collectGenerationTreeBaseline({ root: activeRoot, label: 'active' });
  const retained = await collectGenerationTreeBaseline({ root: retainedRoot, label: 'retained' });
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: NEWR, newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, managedRoot: dataDir,
    oldBaseline: synth(retained, path.join(dataDir, 'instances', INSTANCE)),
    candidateBaseline: synth(active, stagingRoot) });
  const intentOut = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' } });
  let authority = intentOut.authority;
  for (const phase of phases) { const p = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase, authority }); authority = p.authority ?? authority; }
  const latest = await appendGenerationPhase; // no-op to keep lint quiet
  const record = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intentOut.intentSha256, envelope });
  const db = openDatabase(path.join(base, 'db/mc001.sqlite'), MIGRATIONS); const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r101-postcommit' });
  const lock = await locks.acquire(INSTANCE, { purpose: LOCK.purpose, operationId: LOCK.operationId });
  persistGenerationBindingRecord({ dataDir, record, locks, lockToken: lock.ownerToken, createParents: true });
  await lock.release();
  return { base, dataDir, activeRoot, retainedRoot, stagingRoot, active, retained, record, db };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('cold db_committed: actual binding/journal chain/active candidate/retained old, no old deletion, staging absent; never authorizing', async () => {
  const f = await fixture();
  try {
    const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
    assert.equal(out.matched, true); assert.equal(out.phase, 'db_committed'); assert.equal(out.label, 'db_committed'); assert.equal(out.postcommit, true);
    assert.deepEqual(out.checks, { binding: true, journalChain: true, active: true, retained: true, stagingAbsent: true, oldRetainedPresent: true });
    assert.equal(out.stagingAbsent, true); assert.equal(out.oldRetainedPresent, true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    assert.equal(out.noDbWrites, true); assert.equal(out.noJvmStart, true);
    assert.equal('dataDir' in out, false); assert.equal('instanceId' in out, false); assert.equal('markerRecord' in out, false);
    assert.equal(JSON.stringify(out).includes(f.dataDir), false);
  } finally { cleanup(f); }
});

test('optional new_installed label is separate/pre-postcommit; cleanup_done rejected; missing old/staging/tree/binding rejected', async () => {
  // new_installed separate label
  {
    const f = await fixture({ phases: ['old_moved', 'new_installed'] });
    try {
      const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed' });
      assert.equal(out.matched, true); assert.equal(out.phase, 'new_installed'); assert.equal(out.postcommit, false);
    } finally { cleanup(f); }
  }
  // cleanup_done latest, strict observer rejects even with retained present
  {
    const f = await fixture({ phases: ['old_moved', 'new_installed', 'db_committed', 'cleanup_done'] });
    try {
      const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'FORWARD_POSTCOMMIT_CLEANUP_DONE_BASELINE_MISSING'); assert.equal(out.journalChain, undefined);
    } finally { cleanup(f); }
  }
  // old retained missing / no old deletion
  {
    const f = await fixture();
    try {
      fs.rmSync(f.retainedRoot, { recursive: true, force: true });
      const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'FORWARD_POSTCOMMIT_OLD_RETAINED_MISSING'); assert.equal(out.oldRetainedPresent, undefined);
    } finally { cleanup(f); }
  }
  // staging present
  {
    const f = await fixture();
    try {
      fs.mkdirSync(f.stagingRoot, { recursive: true });
      const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'FORWARD_POSTCOMMIT_STAGING_PRESENT');
    } finally { cleanup(f); }
  }
  // active candidate tamper
  {
    const f = await fixture();
    try {
      fs.writeFileSync(path.join(f.activeRoot, 'world/level.dat'), 'TAMPERED', { mode: 0o600 });
      const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'FORWARD_POSTCOMMIT_ACTIVE_TREE_MISMATCH');
    } finally { cleanup(f); }
  }
  // missing db_committed
  {
    const f = await fixture({ phases: ['old_moved', 'new_installed'] });
    try {
      const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'FORWARD_POSTCOMMIT_PHASE_MISMATCH');
    } finally { cleanup(f); }
  }
  // binding missing
  {
    const f = await fixture();
    try {
      fs.unlinkSync(path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.json`));
      const out = await observeColdForwardPostcommit({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'FORWARD_POSTCOMMIT_BINDING_MISSING');
    } finally { cleanup(f); }
  }
});
