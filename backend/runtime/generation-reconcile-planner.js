// Round85 private TEST-ONLY reconcile dry-run planner. It composes the existing
// durable journal, paired DB projection, witnessed real-FS observer and the
// pure protocol classifier to choose only rollback/no-op/hold. It never infers
// "old -> boot", never writes, never autopublishes, never authorizes recovery.
import { readGenerationIntent, readGenerationPhases } from './new-instance-generation-journal.js';
import { projectGenerationDbState } from './new-instance-generation-db-evidence.js';
import { observeGenerationFilesystem } from './new-instance-generation-observer.js';
import { classifyGenerationSwitch } from './new-instance-generation-protocol.js';

const LOCK_PURPOSES = new Set(['core-write', 'migration']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('GENERATION_RECONCILE_LOCK_REQUIRED', '需要活 lease', { phase });
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('GENERATION_RECONCILE_LOCK_LOST', `${phase} lease 不可用`, { phase }); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) {
    fail('GENERATION_RECONCILE_LOCK_MISMATCH', `${phase} lease 与 lock facts 不一致`, { phase });
  }
}
function flagsFrom(observed, dbEvidence, intent) {
  const activeId = dbEvidence?.evidence?.receipts?.activeId ?? null;
  const inst = dbEvidence?.evidence?.instance ?? null;
  const target = dbEvidence?.evidence?.migration ?? null;
  return {
    fs: observed.observed.fs,
    db: dbEvidence.db,
    oldRootPresent: observed.observed.oldRootPresent,
    oldGenerationPresent: observed.observed.oldGenerationPresent,
    newRootPresent: observed.observed.newRootPresent,
    stagingPresent: observed.observed.stagingPresent,
    oldReceiptActive: activeId === intent.oldReceiptId,
    newReceiptActive: activeId === intent.newReceiptId,
    instanceTargetMetadata: Boolean(inst && target && inst.core === target.toCore && inst.mcVersion === target.toVersion),
  };
}

export async function planGenerationReconcile({ journalParent, instanceId, nonce, authority, migrationId, witness, roots, locks, lockToken, lock, decision = 'auto' } = {}) {
  if (!lock || typeof lock !== 'object' || !LOCK_PURPOSES.has(lock.purpose) || typeof lock.operationId !== 'string' || !lock.operationId) fail('GENERATION_RECONCILE_LOCK_FACTS_INVALID', 'lock facts 非法');
  if (!['auto', 'rollback'].includes(decision)) fail('GENERATION_RECONCILE_DECISION_INVALID', 'decision 仅 auto/rollback，无 autopublish');
  assertLease(locks, instanceId, lockToken, lock, 'before');
  const initial = await readGenerationIntent({ journalParent, instanceId, nonce, authority });
  if (initial.durableAuthority !== true) fail('GENERATION_RECONCILE_INTENT_NOT_DURABLE', 'initial intent 无 durable authority');
  const phases = await readGenerationPhases({ journalParent, instanceId, nonce, authority });
  const dbEvidence = projectGenerationDbState({ db: roots.db, instanceId, migrationId, intentNonce: nonce });
  const observed = await observeGenerationFilesystem({ instanceRoot: roots.instanceRoot, oldGenerationRoot: roots.oldGenerationRoot, stagingRoot: roots.stagingRoot, intent: initial.intent, witness });
  const intent = {
    schemaVersion: 1, instanceId: initial.intent.instanceId, nonce: initial.intent.nonce,
    oldGenerationId: initial.intent.oldGenerationId, newGenerationId: initial.intent.newGenerationId,
    oldReceiptId: initial.intent.oldReceiptId, newReceiptId: initial.intent.newReceiptId,
    phase: phases.latestPhase, durableIntent: true, intentFsync: true,
  };
  const classification = classifyGenerationSwitch({ schemaVersion: 1, intent, observed: flagsFrom(observed, dbEvidence, intent), decision });
  let action = 'hold'; let reason = classification.reason; let bootInferred = false;
  if (classification.action === 'rollback_old') { action = 'rollback_old'; reason = classification.reason; }
  else if (classification.action === 'abort') { action = 'noop'; reason = 'FS_OLD_DB_OLD_NOOP'; bootInferred = false; }
  else if (classification.action === 'finalize_committed') { action = 'noop'; reason = 'COMMITTED_FINALIZED_NOOP'; }
  else if (classification.action === 'finalize_commit') { action = 'hold'; reason = 'COMMIT_DIRECTION_REQUIRES_OPERATOR'; }
  assertLease(locks, instanceId, lockToken, lock, 'after');
  return Object.freeze({
    schemaVersion: 1, status: action === 'hold' ? 'reconcile_hold' : 'reconcile_dry_run',
    action, reason, bootInferred: false, rollbackDirection: action === 'rollback_old' ? 'old' : null,
    intent: Object.freeze({ instanceId, nonce, oldGenerationId: initial.intent.oldGenerationId, newGenerationId: initial.intent.newGenerationId }),
    observed: Object.freeze({ fs: observed.observed.fs, db: dbEvidence.db, witnessState: observed.witnessState }),
    classification: Object.freeze({ action: classification.action, safe: classification.safe, requiresOperator: classification.requiresOperator }),
    db: Object.freeze({ state: dbEvidence.db, reason: dbEvidence.reason, migrationId }),
    dryRun: true, noWrites: true, limitations: Object.freeze(['SAME_UID_ANCESTOR_NOT_PROTECTED']),
    authorization: false, publicationAuthorized: false, recoveryAuthorized: false,
  });
}
