import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildGenerationWitnessPlan, validateGenerationWitness } from '../runtime/generation-witness.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const digest = (files) => createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex');
function basePlan() {
  return buildGenerationWitnessPlan({
    instanceId: U(1),
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: '/data/old', dev: 100, ino: 200 },
      new: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: '/data/new', dev: 100, ino: 201 },
    },
    lock: { operationId: 'op-r75', purpose: 'core-write' },
  });
}
function witness(side) {
  const files = [{ rel: 'world/level.dat', size: 10, sha256: SHA(side === 'old' ? 'c' : 'd') }];
  return {
    schemaVersion: 1, witnessId: U(side === 'old' ? 20 : 21), instanceId: U(1), nonce: U(9), side,
    generationId: side === 'old' ? U(2) : U(3), receiptId: side === 'old' ? U(4) : U(5),
    artifactSha256: SHA(side === 'old' ? 'a' : 'b'), rootRealpath: side === 'old' ? '/data/old' : '/data/new',
    dev: 100, ino: side === 'old' ? 200 : 201, snapshotPhase: 'post-first-write-quiesced',
    worldWritten: true, quiesced: true, capturedAtMs: 1000, files, contentDigest: digest(files),
    lock: { operationId: 'op-r75', purpose: 'core-write' },
  };
}

test('Round75 witness plan/validator: post-first-write quiesced evidence validated, never authorizes', () => {
  const plan = basePlan(); const out = validateGenerationWitness({ plan, witnesses: [witness('old'), witness('new')] });
  assert.equal(out.status, 'witness_validated'); assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
  assert.equal(out.noWrites, true); assert.deepEqual(out.sides, ['old', 'new']);
  assert.equal(out.snapshotPhase, 'post-first-write-quiesced'); assert.equal(out.proofKind, 'post-first-write-shutdown');
  console.log('ROUND75-WITNESS ' + JSON.stringify({ validated: true, authorization: false, noWrites: true, postFirstWrite: true }));
});

test('Round75 witness rejects trial/frozen snapshot, content/identity/lock/set mismatches', () => {
  const plan = basePlan();
  let w = witness('old'); w.snapshotPhase = 'trial';
  assert.throws(() => validateGenerationWitness({ plan, witnesses: [w, witness('new')] }), (e) => e.code === 'WITNESS_PRE_FIRST_WRITE');
  w = witness('old'); w.contentDigest = SHA('e');
  assert.throws(() => validateGenerationWitness({ plan, witnesses: [w, witness('new')] }), (e) => e.code === 'WITNESS_CONTENT_DIGEST_MISMATCH');
  w = witness('old'); w.dev = 999;
  assert.throws(() => validateGenerationWitness({ plan, witnesses: [w, witness('new')] }), (e) => e.code === 'WITNESS_IDENTITY_MISMATCH');
  w = witness('old'); w.lock.operationId = 'other-op';
  assert.throws(() => validateGenerationWitness({ plan, witnesses: [w, witness('new')] }), (e) => e.code === 'WITNESS_LOCK_MISMATCH');
  assert.throws(() => validateGenerationWitness({ plan, witnesses: [witness('old')] }), (e) => e.code === 'WITNESS_SET_INVALID');
  assert.throws(() => validateGenerationWitness({ plan, witnesses: [witness('old'), witness('old')] }), (e) => e.code === 'WITNESS_SET_INVALID');
  assert.throws(() => buildGenerationWitnessPlan({ instanceId: U(1), journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(2), oldReceiptId: U(4), newReceiptId: U(5) }, slots: { old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: '/x', dev: 1, ino: 2 }, new: { generationId: U(2), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: '/y', dev: 1, ino: 3 } }, lock: { operationId: 'op', purpose: 'core-write' } }), (e) => e.code === 'WITNESS_ID_COLLISION');
});


test('Round75 plan roots canonical/disjoint + deterministic plan revalidation', () => {
  assert.throws(() => buildGenerationWitnessPlan({
    instanceId: U(1),
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: '/data/old', dev: 1, ino: 2 },
      new: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: '/data/old', dev: 1, ino: 3 },
    }, lock: { operationId: 'op', purpose: 'core-write' },
  }), (e) => e.code === 'WITNESS_ROOT_OVERLAP');
  assert.throws(() => buildGenerationWitnessPlan({
    instanceId: U(1),
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: '/data//old', dev: 1, ino: 2 },
      new: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: '/data/new', dev: 1, ino: 3 },
    }, lock: { operationId: 'op', purpose: 'core-write' },
  }), (e) => e.code === 'WITNESS_SCHEMA_INVALID');
  const plan = basePlan(); const forged = JSON.parse(JSON.stringify(plan));
  forged.slots.new.rootRealpath = '/data/old/../new';
  assert.throws(() => validateGenerationWitness({ plan: forged, witnesses: [witness('old'), witness('new')] }), (e) => ['WITNESS_SCHEMA_INVALID', 'WITNESS_PLAN_REVALIDATION_FAILED'].includes(e.code));
  const overlap = JSON.parse(JSON.stringify(plan)); overlap.slots.new.rootRealpath = '/data/old/nested';
  assert.throws(() => validateGenerationWitness({ plan: overlap, witnesses: [witness('old'), witness('new')] }), (e) => ['WITNESS_ROOT_OVERLAP', 'WITNESS_PLAN_REVALIDATION_FAILED'].includes(e.code));
});
