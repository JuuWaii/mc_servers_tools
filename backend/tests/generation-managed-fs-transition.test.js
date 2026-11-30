import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { planManagedFsTransition } from '../runtime/generation-managed-fs-transition.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const LOCK = { operationId: 'r94-op', purpose: 'core-write' };
function baseline(rootRel, size, hash, ino) {
  const entries = [{ rel: 'server/server.jar', type: 'file', size, sha256: hash, dev: 1, ino, mode: 0o100644, nlink: 1, mtimeMs: 1, ctimeMs: 1 }];
  return {
    schemaVersion: 1, kind: 'generation-tree-rollback-baseline', entries, fileCount: 1, dirCount: 0, totalBytes: size,
    rootIdentity: { dev: 1, ino, mode: 0o40755, nlink: 2, mtimeMs: 1, ctimeMs: 1 },
    rootRealpath: `/data/${rootRel}`,
    digest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, entries })).digest('hex'),
  };
}
function make() {
  const p = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: U(5), newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({
    plan: p,
    oldBaseline: baseline(`instances/${p.instanceId}`, 10, SHA('a'), 100),
    candidateBaseline: baseline(`generation-staging/${p.instanceId}/${p.nonce}`, 20, SHA('b'), 101),
  });
  const record = buildGenerationBindingRecord({ migrationId: U(10), intentSha256: SHA('c'), envelope });
  const bytes = encodeGenerationBindingRecord(record);
  const old = { contentDigest: envelope.roles.old.contentDigest, identityDigest: envelope.roles.old.identityDigest };
  const candidate = { contentDigest: envelope.roles.candidate.contentDigest, identityDigest: envelope.roles.candidate.identityDigest };
  return { p, envelope, record, bytes, old, candidate };
}
function obs(phase, active, candidate, retained, dbMoved = false) { return { phase, dbMoved, active, candidate, retained }; }

test('Round94 forward plan exact old->retained, stage->active + exact rollback; no writes/auth', () => {
  const m = make();
  const out = planManagedFsTransition({ recordBytes: m.bytes, mode: 'forward', observed: obs('prepared', m.old, m.candidate, null) });
  assert.equal(out.action, 'switch_forward'); assert.equal(out.phase, 'prepared'); assert.equal(out.noRename, true); assert.equal(out.noWrites, true);
  assert.equal(out.authorization, false); assert.equal(out.startAuthorized, false); assert.equal(out.recoveryAuthorized, false);
  assert.equal(out.steps.length, 2);
  assert.equal(out.steps[0].from, `instances/${m.p.instanceId}`); assert.equal(out.steps[0].to, `generations/${m.p.instanceId}/old-${m.p.nonce}`);
  assert.equal(out.steps[1].from, `generation-staging/${m.p.instanceId}/${m.p.nonce}`); assert.equal(out.steps[1].to, `instances/${m.p.instanceId}`);
  assert.deepEqual(out.rollbackSteps.map((s) => [s.fromRole, s.toRole]), [['active', 'candidate'], ['retained', 'active']]);
  assert.equal(out.record.migrationId, U(10)); assert.equal(out.record.intentSha256, SHA('c'));
  console.log('ROUND94-FS-PLAN ' + JSON.stringify({ action: out.action, steps: 2, rollbackSteps: 2, noRename: true, authorization: false }));
});

test('Round94 exact precommit rollback old_moved/new_installed; reject phase/db/digest/record mismatch', () => {
  const m = make();
  const oldMoved = planManagedFsTransition({ recordBytes: m.bytes, mode: 'rollback', observed: obs('old_moved', null, m.candidate, m.old) });
  assert.equal(oldMoved.action, 'rollback'); assert.equal(oldMoved.steps.length, 1); assert.equal(oldMoved.physicalAhead, 0);
  assert.deepEqual([oldMoved.steps[0].fromRole, oldMoved.steps[0].toRole], ['retained', 'active']);
  const newInstalled = planManagedFsTransition({ recordBytes: m.bytes, mode: 'rollback', observed: obs('new_installed', m.candidate, null, m.old) });
  assert.equal(newInstalled.action, 'rollback'); assert.equal(newInstalled.steps.length, 2); assert.equal(newInstalled.physicalAhead, 0);
  assert.deepEqual(newInstalled.steps.map((s) => [s.fromRole, s.toRole]), [['active', 'candidate'], ['retained', 'active']]);
  // Physical-ahead one step before phase append: accepted only for rollback.
  const aheadOldMoved = planManagedFsTransition({ recordBytes: m.bytes, mode: 'rollback', observed: obs('prepared', null, m.candidate, m.old) });
  assert.equal(aheadOldMoved.action, 'rollback'); assert.equal(aheadOldMoved.physicalAhead, 1); assert.equal(aheadOldMoved.steps.length, 1);
  const aheadNewInstalled = planManagedFsTransition({ recordBytes: m.bytes, mode: 'rollback', observed: obs('old_moved', m.candidate, null, m.old) });
  assert.equal(aheadNewInstalled.action, 'rollback'); assert.equal(aheadNewInstalled.physicalAhead, 1); assert.equal(aheadNewInstalled.steps.length, 2);
  assert.throws(() => planManagedFsTransition({ recordBytes: m.bytes, mode: 'forward', observed: obs('prepared', null, m.candidate, m.old) }), (e) => e.code === 'FS_TRANSITION_PHYSICAL_AHEAD_FORWARD_DENIED');
  assert.throws(() => planManagedFsTransition({ recordBytes: m.bytes, mode: 'rollback', observed: obs('prepared', m.candidate, null, m.old) }), (e) => e.code === 'FS_TRANSITION_PHASE_INVALID');
  assert.throws(() => planManagedFsTransition({ recordBytes: m.bytes, mode: 'forward', observed: obs('old_moved', null, m.candidate, m.old) }), (e) => e.code === 'FS_TRANSITION_PHASE_INVALID');
  assert.throws(() => planManagedFsTransition({ recordBytes: m.bytes, mode: 'rollback', observed: obs('prepared', m.old, m.candidate, null) }), (e) => e.code === 'FS_TRANSITION_PHASE_INVALID');
  assert.throws(() => planManagedFsTransition({ recordBytes: m.bytes, mode: 'forward', observed: obs('prepared', m.old, m.candidate, null, true) }), (e) => e.code === 'FS_TRANSITION_DB_MOVED');
  assert.throws(() => planManagedFsTransition({ recordBytes: m.bytes, mode: 'forward', observed: obs('prepared', { ...m.old, contentDigest: SHA('d') }, m.candidate, null) }), (e) => e.code === 'FS_TRANSITION_DIGEST_MISMATCH');
  assert.throws(() => planManagedFsTransition({ recordBytes: m.bytes, mode: 'forward', observed: obs('prepared', m.old, m.candidate, null), expectedMigrationId: U(99) }), (e) => e.code === 'BINDING_RECORD_MIGRATION_MISMATCH');
  const t = Buffer.from(m.bytes); t[10] ^= 1;
  assert.throws(() => planManagedFsTransition({ recordBytes: t, mode: 'forward', observed: obs('prepared', m.old, m.candidate, null) }), (e) => ['BINDING_RECORD_DECODE_INVALID', 'BINDING_RECORD_NOT_CANONICAL'].includes(e.code));
});
