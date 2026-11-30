// Round83 private transaction-aware producer/readback binding for the
// pre-first-write generation path. Binds the candidate receipt (txn new
// receipt) to a denied JVM first-write permission in one read transaction under
// the exact same lease. It never writes DB/FS, promotes, or authorizes start.
import { createHash } from 'node:crypto';
import { buildPreFirstWritePublicationPlan, validatePreFirstWritePublicationEvidence } from './generation-pre-first-write-evidence.js';

const PENDING_PHASES = new Set(['candidate_ready', 'trial_attested', 'switch_intent', 'backup_ready', 'promoted']);
const CANDIDATE_RECEIPT_STATUSES = new Set(['superseded', 'revoked']);
function fail(code, message, extra = {}) { const e = new Error(message); e.code = code; Object.assign(e, extra); throw e; }
function same(a, b) { return a !== null && b !== null && a.id === b.id && a.artifactSha256 === b.artifactSha256; }
function assertLease(locks, plan, token, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('GENERATION_BINDING_LOCK_REQUIRED', '需要活 lease', { phase });
  let details;
  try { details = locks.assertOwned(plan.instanceId, token, { purpose: plan.lock.purpose }); }
  catch { fail('GENERATION_BINDING_LOCK_LOST', `${phase} lease 不可用`, { phase }); }
  if (!details || details.holderPurpose !== plan.lock.purpose || details.holderOperationId !== plan.lock.operationId) {
    fail('GENERATION_BINDING_LOCK_MISMATCH', `${phase} lease operation/purpose 与 plan 不一致`, { phase });
  }
}
function revalidatePlan(plan) {
  if (!plan || typeof plan !== 'object') fail('GENERATION_BINDING_PLAN_INVALID', 'plan 缺失');
  const rebuilt = buildPreFirstWritePublicationPlan({ instanceId: plan.instanceId, journal: plan.journal, slots: plan.slots, lock: plan.lock });
  if (JSON.stringify(rebuilt) !== JSON.stringify(plan)) fail('GENERATION_BINDING_PLAN_INVALID', 'plan 非 canonical');
  return rebuilt;
}
function readDbFacts(db, plan) {
  const inst = db.prepare('SELECT state,deleted_at_ms FROM instance WHERE id=? LIMIT 1').get(plan.instanceId) ?? null;
  if (!inst || inst.deleted_at_ms !== null || !['stopped', 'crashed'].includes(inst.state)) {
    fail('GENERATION_BINDING_INSTANCE_STATE_INVALID', 'instance 必须 stopped/crashed 且未删除', { state: inst?.state ?? null });
  }
  const active = db.prepare(`SELECT id,artifact_sha256,status,superseded_at_ms FROM instance_core_receipt
    WHERE instance_id=? AND status='active' LIMIT 2`).all(plan.instanceId);
  if (active.length !== 1) fail('GENERATION_BINDING_ACTIVE_RECEIPT_INVALID', 'active receipt 必须唯一', { count: active.length });
  if (active[0].id !== plan.slots.old.receiptId || active[0].artifact_sha256 !== plan.slots.old.artifactSha256) {
    fail('GENERATION_BINDING_OLD_RECEIPT_MISMATCH', 'active receipt 不匹配 retained old slot');
  }
  const rows = db.prepare(`SELECT m.id AS migration_id,m.state,t.phase,t.commit_nonce,t.old_receipt_id,t.new_receipt_id,t.artifact_sha256
    FROM instance_migration m JOIN instance_migration_txn t ON t.migration_id=m.id
    WHERE m.instance_id=? AND (t.commit_nonce=? OR t.old_receipt_id=? OR t.new_receipt_id=?)`).all(
    plan.instanceId, plan.journal.nonce, plan.journal.oldReceiptId, plan.journal.newReceiptId,
  );
  if (rows.length !== 1) fail('GENERATION_BINDING_TXN_UNPROVEN_REQUIRED', '必须存在唯一 matching pending migration txn', { count: rows.length });
  const txn = rows[0];
  if (txn.state !== 'prepared' || !PENDING_PHASES.has(txn.phase) || txn.commit_nonce !== null
    || txn.old_receipt_id !== plan.journal.oldReceiptId || txn.new_receipt_id !== plan.journal.newReceiptId
    || txn.artifact_sha256 !== plan.slots.candidate.artifactSha256) {
    fail('GENERATION_BINDING_DB_STATE_INVALID', 'DB 不是 current prepared/uncommitted candidate state', { migrationId: txn.migration_id });
  }
  const candidate = db.prepare(`SELECT id,instance_id,artifact_sha256,status,migration_id,superseded_at_ms FROM instance_core_receipt WHERE id=? LIMIT 1`).get(plan.journal.newReceiptId) ?? null;
  if (candidate) {
    if (candidate.instance_id !== plan.instanceId
      || candidate.artifact_sha256 !== plan.slots.candidate.artifactSha256
      || !CANDIDATE_RECEIPT_STATUSES.has(candidate.status)
      || candidate.migration_id !== txn.migration_id
      || candidate.superseded_at_ms === null) {
      fail('GENERATION_BINDING_CANDIDATE_RECEIPT_INVALID', 'candidate receipt 与 txn/plan 不一致、status 不在 allowlist 或已发布', { status: candidate.status, migrationId: candidate.migration_id });
    }
  }
  const proc = db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(plan.instanceId).c;
  if (proc !== 0) fail('GENERATION_BINDING_JVM_PRESENT', 'instance 仍有 JVM/process row，拒绝 first-write binding', { processRows: proc });
  return { active: active[0], txn, candidate, processRows: proc };
}
function bindingRecord(plan, evidence, facts) {
  return {
    schemaVersion: 1, kind: 'pre-first-write-generation-binding', status: 'bound_unproven',
    instanceId: plan.instanceId, nonce: plan.journal.nonce,
    candidateReceipt: { id: plan.journal.newReceiptId, artifactSha256: plan.slots.candidate.artifactSha256, rowPresent: facts.candidate !== null, published: false },
    retainedOldReceipt: { id: facts.active.id, artifactSha256: facts.active.artifact_sha256, active: true },
    db: { migrationId: facts.txn.migration_id, state: facts.txn.state, phase: facts.txn.phase, commitNonce: facts.txn.commit_nonce },
    fs: { proofKind: evidence.proofKind, evidenceSha256: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'), finalAccepted: false, unproven: true },
    jvmFirstWrite: { permission: 'denied', allowed: false, launchAuthorized: false, processRows: facts.processRows, reason: 'PRE_FIRST_WRITE_PUBLICATION_PENDING' },
    dbTransaction: { mode: 'read-only-snapshot', snapshotOnly: true, readOnly: true, sameTransaction: true, committedReadOnly: true, writeAuthorization: false },
    lock: { operationId: plan.lock.operationId, purpose: plan.lock.purpose },
    authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true,
  };
}

export function produceFirstWriteBinding({ db, plan, evidence, locks, lockToken } = {}) {
  plan = revalidatePlan(plan);
  const validation = validatePreFirstWritePublicationEvidence({ plan, evidence });
  if (validation.authorization || validation.publicationAuthorized || validation.startAuthorized) fail('GENERATION_BINDING_AUTH_FORBIDDEN', 'validator 不得授权');
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') fail('GENERATION_BINDING_DB_REQUIRED', '需要 SQLite db');
  assertLease(locks, plan, lockToken, 'before');
  db.exec('BEGIN');
  try {
    const facts = readDbFacts(db, plan);
    const record = bindingRecord(plan, evidence, facts);
    // Producer/readback continued in the same transaction and lock.
    const readbackFacts = readDbFacts(db, plan);
    if (JSON.stringify(readbackFacts) !== JSON.stringify(facts)) fail('GENERATION_BINDING_READBACK_MISMATCH', '同一事务 readback 与 producer facts 不一致');
    assertLease(locks, plan, lockToken, 'after');
    db.exec('COMMIT');
    return Object.freeze({ ...record, readback: Object.freeze({ verified: true, sameTransaction: true, sameLock: true }) });
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}
