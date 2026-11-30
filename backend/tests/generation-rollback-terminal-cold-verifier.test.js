import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { collectGenerationPairBaseline } from '../runtime/generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { buildManagedRollbackCompletion } from '../runtime/generation-managed-rollback-completion.js';
import { persistGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';
import { persistManagedRollbackMarker } from '../runtime/generation-rollback-marker-store.js';
import { verifyColdRollbackTerminal } from '../runtime/generation-rollback-terminal-cold-verifier.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1); const NONCE = U(9); const OLDGEN = U(2); const NEWGEN = U(3); const OLDR = U(4); const NEWR = U(5); const MIG = U(10); const TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r97-cold-'))); }
function makeTree(root, files) { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); for (const [rel, body] of Object.entries(files)) { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, body, { mode: 0o600 }); } }
async function fixture() {
  const base = temp(); const dataDir = path.join(base, 'data'); const journalParent = path.join(dataDir, 'generation-journal');
  fs.mkdirSync(dataDir); fs.mkdirSync(journalParent);
  const oldRoot = path.join(dataDir, 'instances', INSTANCE); const candidateRoot = path.join(dataDir, 'generation-staging', INSTANCE, NONCE); const retainedRoot = path.join(dataDir, 'generations', INSTANCE, `old-${NONCE}`);
  makeTree(oldRoot, { 'server/server.jar': 'OLD', 'world/level.dat': 'OLDLEVEL' });
  makeTree(candidateRoot, { 'server/server.jar': 'NEW', 'world/level.dat': 'NEWLEVEL' });
  const pair = await collectGenerationPairBaseline({ oldRoot, stagingRoot: candidateRoot });
  const plan = { instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: NEWR, newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan, managedRoot: dataDir, oldBaseline: pair.old, candidateBaseline: pair.staging });
  const intentOut = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLDGEN, newGenerationId: NEWGEN, oldReceiptId: OLDR, newReceiptId: NEWR, phase: 'prepared' } });
  const phase = await appendGenerationPhase({ journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'old_moved', authority: intentOut.authority });
  const record = buildGenerationBindingRecord({ migrationId: MIG, intentSha256: intentOut.intentSha256, envelope });
  const recordBytes = encodeGenerationBindingRecord(record);
  const dbFacts = { migrationId: MIG, operationId: TERMINAL, migrationState: 'prepared', txnPhase: 'trial_attested', commitNonce: null, oldReceipt: { id: OLDR, artifactSha256: SHA('a'), artifactSize: 10 }, processRows: 0 };
  const observed = { active: { contentDigest: envelope.roles.old.contentDigest, identityDigest: envelope.roles.old.identityDigest }, candidate: { contentDigest: envelope.roles.candidate.contentDigest, identityDigest: envelope.roles.candidate.identityDigest }, retained: null };
  const completion = buildManagedRollbackCompletion({ recordBytes, journal: { intentSha256: intentOut.intentSha256, lastPhaseSha256: phase.phaseSha256, lastPhase: 'old_moved' }, db: dbFacts, observed, terminalRollbackOperationId: TERMINAL });
  const db = openDatabase(path.join(base, 'db/mc001.sqlite'), MIGRATIONS); const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r97-cold' });
  const lock = await locks.acquire(INSTANCE, { purpose: LOCK.purpose, operationId: LOCK.operationId });
  persistGenerationBindingRecord({ dataDir, record, locks, lockToken: lock.ownerToken, createParents: true });
  persistManagedRollbackMarker({ dataDir, completion, locks, lockToken: lock.ownerToken, lock: LOCK });
  await lock.release();
  return { base, dataDir, oldRoot, candidateRoot, retainedRoot, journalParent, intentOut, db, locks };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('cold terminal predicate after restart: no lease/mint, actual marker/binding/trees/journal; sanitized only', async () => {
  const f = await fixture();
  try {
    const out = await verifyColdRollbackTerminal({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
    assert.equal(out.matched, true); assert.deepEqual(out.checks, { marker: true, binding: true, journalTail: true, oldTree: true, candidateTree: true, retainedAbsent: true });
    assert.equal(out.reasonCode, null); assert.equal(out.leaseRequired, false); assert.equal(out.noWrites, true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    assert.equal('dataDir' in out, false); assert.equal('instanceId' in out, false); assert.equal('markerRecord' in out, false); assert.equal('bindingRecord' in out, false); assert.equal('lockToken' in out, false);
    assert.equal(JSON.stringify(out).includes(f.dataDir), false);
  } finally { cleanup(f); }
});

test('cold terminal predicate rejects actual tree/journal/retained/marker/binding tampering', async () => {
  // old tree
  {
    const f = await fixture();
    try { fs.writeFileSync(path.join(f.oldRoot, 'world/level.dat'), 'TAMPERED', { mode: 0o600 });
      const out = await verifyColdRollbackTerminal({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.checks.oldTree, false); assert.equal(out.reasonCode, 'ROLLBACK_COLD_OLD_TREE_MISMATCH');
    } finally { cleanup(f); }
  }
  // candidate tree
  {
    const f = await fixture();
    try { fs.writeFileSync(path.join(f.candidateRoot, 'world/level.dat'), 'TAMPERED', { mode: 0o600 });
      const out = await verifyColdRollbackTerminal({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.checks.candidateTree, false); assert.equal(out.reasonCode, 'ROLLBACK_COLD_CANDIDATE_TREE_MISMATCH');
    } finally { cleanup(f); }
  }
  // journal tail ahead
  {
    const f = await fixture();
    try { await appendGenerationPhase({ journalParent: f.journalParent, instanceId: INSTANCE, nonce: NONCE, phase: 'new_installed', authority: f.intentOut.authority });
      const out = await verifyColdRollbackTerminal({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.checks.journalTail, false); assert.equal(out.reasonCode, 'ROLLBACK_COLD_JOURNAL_PHASE_MISMATCH');
    } finally { cleanup(f); }
  }
  // retained present
  {
    const f = await fixture();
    try { fs.mkdirSync(f.retainedRoot, { recursive: true });
      const out = await verifyColdRollbackTerminal({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.checks.oldTree, false); assert.equal(out.reasonCode, 'ROLLBACK_COLD_RETAINED_PRESENT');
    } finally { cleanup(f); }
  }
  // marker missing
  {
    const f = await fixture();
    try { fs.unlinkSync(path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.rollback.json`));
      const out = await verifyColdRollbackTerminal({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'ROLLBACK_COLD_MARKER_MISSING');
    } finally { cleanup(f); }
  }
  // binding missing
  {
    const f = await fixture();
    try { fs.unlinkSync(path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.json`));
      const out = await verifyColdRollbackTerminal({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE });
      assert.equal(out.matched, false); assert.equal(out.reasonCode, 'ROLLBACK_COLD_BINDING_MISSING');
    } finally { cleanup(f); }
  }
});
