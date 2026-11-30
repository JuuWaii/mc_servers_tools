import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyGenerationSwitch } from '../runtime/new-instance-generation-protocol.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
function base() {
  return {
    schemaVersion: 1,
    intent: { schemaVersion: 1, instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: 'old-r', newReceiptId: 'new-r', phase: 'new_installed', durableIntent: true, intentFsync: true },
    observed: { fs: 'new_plus_oldgen', db: 'old', oldRootPresent: false, oldGenerationPresent: true, newRootPresent: true, stagingPresent: false, oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false },
    decision: 'auto',
  };
}

test('Round62 protocol: durable intent and safe rollback/commit directions', () => {
  let p = classifyGenerationSwitch(base());
  assert.equal(p.action, 'rollback_old'); assert.equal(p.publicationAuthorized, false); assert.equal(p.noWrites, true);
  p = classifyGenerationSwitch({ ...base(), decision: 'commit' });
  assert.equal(p.action, 'finalize_commit'); assert.equal(p.publicationAuthorized, false); assert.equal(p.safe, false);
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'prepared' }, observed: { ...base().observed, fs: 'old_intact', oldRootPresent: true, oldGenerationPresent: false, newRootPresent: false, stagingPresent: true } });
  assert.equal(p.action, 'abort'); assert.equal(p.reason, 'FS_OLD_DB_OLD_SAFE_ABORT');
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'old_moved' }, observed: { ...base().observed, fs: 'old_moved', oldRootPresent: false, oldGenerationPresent: true, newRootPresent: false, stagingPresent: true } });
  assert.equal(p.action, 'rollback_old'); assert.equal(p.reason, 'FS_OLD_MOVED_DB_OLD');
  console.log('ROUND62-PROTOCOL ' + JSON.stringify({ rollback: true, commitDirection: true, noWrites: true, publicationAuthorized: false }));
});

test('Round62 protocol: committed never rolls back; unknown/partial/FS mismatch fail closed', () => {
  let p = classifyGenerationSwitch({ ...base(), observed: { ...base().observed, fs: 'new_installed', db: 'new_committed', oldRootPresent: false, oldGenerationPresent: true, newRootPresent: true, oldReceiptActive: false, newReceiptActive: true, instanceTargetMetadata: true } });
  assert.equal(p.action, 'finalize_committed'); assert.equal(p.publicationAuthorized, false);
  p = classifyGenerationSwitch({ ...base(), observed: { ...base().observed, db: 'new_committed', newRootPresent: false } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'FS_OR_RECEIPT_CONSISTENCY_INVALID');
  for (const db of ['new_partial', 'unknown']) {
    p = classifyGenerationSwitch({ ...base(), observed: { ...base().observed, db } });
    assert.equal(p.action, 'hold'); assert.equal(p.reason, 'DB_STATE_NOT_PROVABLE');
  }
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, intentFsync: false } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'INTENT_NOT_DURABLE');
  p = classifyGenerationSwitch({ ...base(), observed: { ...base().observed, oldGenerationPresent: false } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'FS_OR_RECEIPT_CONSISTENCY_INVALID');
  p = classifyGenerationSwitch({ ...base(), observed: { ...base().observed, newReceiptActive: true } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'FS_OR_RECEIPT_CONSISTENCY_INVALID');
  p = classifyGenerationSwitch({ ...base(), observed: { ...base().observed, fs: 'unknown' } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'FS_OR_RECEIPT_CONSISTENCY_INVALID');
});

test('Round62 protocol schema/fail-closed', () => {
  assert.throws(() => classifyGenerationSwitch({ ...base(), extra: true }), (e) => e.code === 'GENERATION_SCHEMA_UNKNOWN_FIELD');
  assert.throws(() => classifyGenerationSwitch({ ...base(), decision: 'publish' }), (e) => e.code === 'GENERATION_DECISION_INVALID');
  const bad = base(); bad.intent.instanceId = 'not-uuid';
  assert.throws(() => classifyGenerationSwitch(bad), (e) => e.code === 'GENERATION_SCHEMA_INVALID');
});


test('Round62 protocol: after-fsync phase lag <=1; crash before phase persistence; phase ahead invalid', () => {
  // Crash after old rename before intent phase persistence: allowed one-stage lag, rollback.
  let p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'prepared' }, observed: { ...base().observed, fs: 'old_moved', oldRootPresent: false, oldGenerationPresent: true, newRootPresent: false, stagingPresent: true } });
  assert.equal(p.action, 'rollback_old'); assert.equal(p.reason, 'FS_OLD_MOVED_DB_OLD');
  // Crash after new rename before phase persistence: allowed one-stage lag.
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'old_moved' }, observed: { ...base().observed, fs: 'new_installed', oldRootPresent: false, oldGenerationPresent: true, newRootPresent: true, stagingPresent: false } });
  assert.equal(p.action, 'rollback_old');
  // Phase ahead of observed FS: invalid.
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'old_moved' }, observed: { ...base().observed, fs: 'old_intact', oldRootPresent: true, oldGenerationPresent: false, newRootPresent: false, stagingPresent: true } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'PHASE_AHEAD_OR_LAG_TOO_LARGE');
  // Phase db_committed while DB old: ahead invalid.
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'db_committed' } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'PHASE_AHEAD_OR_LAG_TOO_LARGE');
  // Lag > 1: prepared vs new installed.
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'prepared' }, observed: { ...base().observed, fs: 'new_installed' } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'PHASE_AHEAD_OR_LAG_TOO_LARGE');
  // cleanup_done with oldgen still present is ahead/mismatch.
  p = classifyGenerationSwitch({ ...base(), intent: { ...base().intent, phase: 'cleanup_done' }, observed: { ...base().observed, db: 'new_committed', oldReceiptActive: false, newReceiptActive: true, instanceTargetMetadata: true } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'PHASE_AHEAD_OR_LAG_TOO_LARGE');
});

test('Round62 protocol: nonce and IDs distinct/canonical', () => {
  let x = base(); x.intent.nonce = 'not-uuid';
  assert.throws(() => classifyGenerationSwitch(x), (e) => e.code === 'GENERATION_SCHEMA_INVALID');
  x = base(); x.intent.nonce = x.intent.oldGenerationId;
  assert.throws(() => classifyGenerationSwitch(x), (e) => e.code === 'GENERATION_ID_COLLISION');
  x = base(); x.intent.newReceiptId = x.intent.oldReceiptId;
  assert.throws(() => classifyGenerationSwitch(x), (e) => e.code === 'GENERATION_ID_COLLISION');
  x = base(); x.intent.newGenerationId = x.intent.oldGenerationId;
  assert.throws(() => classifyGenerationSwitch(x), (e) => e.code === 'GENERATION_ID_COLLISION');
});


test('Round62 protocol: new_only_after_cleanup only with new committed + db/cleanup phase; cardinality strict', () => {
  const newOnly = {
    ...base(),
    intent: { ...base().intent, phase: 'db_committed' },
    observed: { ...base().observed, fs: 'new_only_after_cleanup', db: 'new_committed', oldRootPresent: false, oldGenerationPresent: false, newRootPresent: true, stagingPresent: false, oldReceiptActive: false, newReceiptActive: true, instanceTargetMetadata: true },
  };
  let p = classifyGenerationSwitch(newOnly);
  assert.equal(p.action, 'finalize_committed'); assert.equal(p.publicationAuthorized, false);
  p = classifyGenerationSwitch({ ...newOnly, intent: { ...newOnly.intent, phase: 'cleanup_done' } });
  assert.equal(p.action, 'finalize_committed');
  p = classifyGenerationSwitch({ ...newOnly, observed: { ...newOnly.observed, db: 'old', oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false } });
  assert.equal(p.action, 'hold');
  p = classifyGenerationSwitch({ ...newOnly, intent: { ...newOnly.intent, phase: 'new_installed' } });
  assert.equal(p.action, 'hold'); assert.equal(p.reason, 'PHASE_AHEAD_OR_LAG_TOO_LARGE');

  let x = base(); x.intent.newReceiptId = x.intent.oldGenerationId;
  assert.throws(() => classifyGenerationSwitch(x), (e) => e.code === 'GENERATION_ID_COLLISION');
  x = base(); x.intent.oldReceiptId = U(9); x.intent.nonce = U(9);
  assert.throws(() => classifyGenerationSwitch(x), (e) => e.code === 'GENERATION_ID_COLLISION');
});
