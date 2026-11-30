import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildPreFirstWritePublicationPlan, validatePreFirstWritePublicationEvidence } from '../runtime/generation-pre-first-write-evidence.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const files = [{ rel: 'level.dat', size: 10, sha256: SHA('c') }];
const digest = (f) => createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files: f })).digest('hex');
function plan() {
  return buildPreFirstWritePublicationPlan({
    instanceId: U(1),
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: '/data/old', dev: 100, ino: 200 },
      candidate: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: '/data/candidate', dev: 100, ino: 201 },
    },
    lock: { operationId: 'op-r76', purpose: 'core-write' },
  });
}
function evidence() {
  return {
    schemaVersion: 1, proofKind: 'pre-first-write-publication', evidenceId: U(20), instanceId: U(1), nonce: U(9),
    lastWorld: { worldRelPath: 'world', digest: digest(files), files, rootRealpath: '/data/old/world', dev: 100, ino: 200 },
    old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: '/data/old', dev: 100, ino: 200, worldDigest: digest(files) },
    candidate: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: '/data/candidate', dev: 100, ino: 201, worldDigest: digest(files) },
    retainedOld: { present: true, identityOnly: true, rootRealpath: '/data/old', dev: 100, ino: 200 },
    launch: { state: 'not-started', candidateStarted: false, candidatePid: null },
    lock: { operationId: 'op-r76', purpose: 'core-write' },
  };
}

test('Round76 pre-first-write evidence links last world + receipt + retained old gen; non-authorizing', () => {
  const out = validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: evidence() });
  assert.equal(out.status, 'pre_first_write_evidence_validated');
  assert.equal(out.proofKind, 'pre-first-write-publication');
  assert.equal(out.worldDigest, digest(files)); assert.equal(out.retainedOld, true); assert.equal(out.launchState, 'not-started');
  assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false); assert.equal(out.noWrites, true);
  console.log('ROUND76-PREWRITE ' + JSON.stringify({ validated: true, retainedOld: true, worldDigest: true, launchNotStarted: true, authorization: false }));
});

test('Round76 rejects stale/mismatched world, receipt/identity, retained old, launch, forged plan', () => {
  let e = evidence(); e.lastWorld.digest = SHA('e'); e.lastWorld.files = files;
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_WORLD_DIGEST_MISMATCH');
  e = evidence(); e.candidate.worldDigest = SHA('f');
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_LAST_WORLD_MISMATCH');
  e = evidence(); e.candidate.receiptId = U(99);
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_IDENTITY_MISMATCH');
  e = evidence(); e.retainedOld.identityOnly = false;
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_RETAINED_OLD_UNPROVEN');
  e = evidence(); e.lastWorld.rootRealpath = '/data/other/world';
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_WORLD_ROOT_MISMATCH');
  e = evidence(); e.lastWorld.dev = 999;
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_WORLD_DEVICE_MISMATCH');
  e = evidence(); e.lastWorld.worldRelPath = '../world';
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_SCHEMA_INVALID');
  e = evidence();
  e.lastWorld.files = [{ rel: 'region/r.0.0.mca', size: 1, sha256: SHA('1') }, { rel: 'level.dat', size: 10, sha256: SHA('c') }];
  e.lastWorld.digest = digest(e.lastWorld.files);
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_CONTENT_ORDER');
  e = evidence(); e.launch.candidateStarted = true; e.launch.candidatePid = 123;
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: plan(), evidence: e }), (x) => x.code === 'PREWRITE_LAUNCH_STATE_INVALID');
  const forged = JSON.parse(JSON.stringify(plan())); forged.slots.candidate.rootRealpath = '/data/old/nested';
  assert.throws(() => validatePreFirstWritePublicationEvidence({ plan: forged, evidence: evidence() }), (x) => ['PREWRITE_ROOT_OVERLAP', 'PREWRITE_PLAN_REVALIDATION_FAILED'].includes(x.code));
  assert.throws(() => buildPreFirstWritePublicationPlan({ instanceId: U(1), journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(2), oldReceiptId: U(4), newReceiptId: U(5) }, slots: { old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: '/x', dev: 1, ino: 2 }, candidate: { generationId: U(2), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: '/y', dev: 1, ino: 3 } }, lock: { operationId: 'op', purpose: 'core-write' } }), (x) => x.code === 'PREWRITE_ID_COLLISION');
});
