// Round87 private, bounded operator diagnostic for the managed generation gate.
// It is read-only, never recovers, never authorizes an automatic action, never
// exposes paths, and requires an exact live operation lease before/after.
import { evaluateGenerationStartupGate } from './generation-startup-gate.js';

const LOCK_PURPOSES = new Set(['core-write', 'migration']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('GENERATION_DIAG_LOCK_REQUIRED', '需要活 lease');
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('GENERATION_DIAG_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) {
    fail('GENERATION_DIAG_LOCK_MISMATCH', `${phase} lease 与 lock facts 不一致`);
  }
}
function classificationOf(gate) {
  if (gate.status === 'allow') return 'clear_no_generation';
  if (gate.reason === 'FINALIZED_UNPROVEN') return 'completed_but_unproven';
  if (gate.reason.includes('PENDING')) return 'pending_generation';
  return 'blocked_generation';
}

export async function diagnoseManagedGeneration({ db, instanceId, journalRoot, locks, lockToken, lock } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('GENERATION_DIAG_DB_REQUIRED', '需要 SQLite db');
  if (!lock || typeof lock !== 'object' || !LOCK_PURPOSES.has(lock.purpose) || typeof lock.operationId !== 'string' || !lock.operationId) fail('GENERATION_DIAG_LOCK_FACTS_INVALID', 'lock facts 非法');
  assertLease(locks, instanceId, lockToken, lock, 'before');
  const gate = await evaluateGenerationStartupGate({ db, instanceId, journalRoot });
  assertLease(locks, instanceId, lockToken, lock, 'after');
  return Object.freeze({
    schemaVersion: 1,
    status: 'generation_diagnostics',
    classification: classificationOf(gate),
    gate: Object.freeze({
      status: gate.status,
      reason: gate.reason,
      phase: gate.phase ?? null,
      db: gate.db ?? null,
      migrationIdPresent: Boolean(gate.migrationId),
      noncePresent: Boolean(gate.nonce),
    }),
    futureGate: Object.freeze({ requiresFilesystemWitness: true, automaticAllow: false, operatorReviewRequired: true }),
    automaticRecovery: false,
    recommendation: gate.status === 'allow' ? 'NO_GENERATION_ACTION' : 'OPERATOR_REVIEW',
    noWrites: true,
    authorization: false,
    publicationAuthorized: false,
    recoveryAuthorized: false,
    pathDisclosure: false,
  });
}
