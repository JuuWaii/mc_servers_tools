// R96 private synchronous atomic DB finalization after a NOMINAL verified
// rollback-marker proof. It accepts an opaque proof minted by the fixed verifier;
// no plain expected DTO is accepted. It derives record/DB facts, requires the
// same db root from the prepare parameter, performs exactly two conditional
// updates inside BEGIN IMMEDIATE with no await, and never authorizes startup.
const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
import fs from 'node:fs';
import path from 'node:path';
import { assertVerifiedManagedRollbackMarker, revalidateManagedRollbackMarkerCapability } from './generation-rollback-marker-verifier.js';
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function exact(obj, keys, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('ROLLBACK_DB_SCHEMA_INVALID', `${label} 必须是 object`);
  for (const k of Object.keys(obj)) if (!keys.includes(k)) fail('ROLLBACK_DB_SCHEMA_INVALID', `${label} 未知字段 ${k}`);
  for (const k of keys) if (!(k in obj)) fail('ROLLBACK_DB_SCHEMA_INVALID', `${label} 缺字段 ${k}`);
}
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('ROLLBACK_DB_SCHEMA_INVALID', `${label} sha256 非法`); }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('ROLLBACK_DB_SCHEMA_INVALID', `${label} UUID 非法`); }
function side(v, label) { exact(v, ['generationId', 'receiptId', 'artifactSha256', 'artifactSize', 'contentDigest', 'identityDigest'], label); uuid(v.generationId, `${label}.generationId`); uuid(v.receiptId, `${label}.receiptId`); sha(v.artifactSha256, `${label}.artifactSha256`); if (!Number.isInteger(v.artifactSize) || v.artifactSize <= 0) fail('ROLLBACK_DB_SCHEMA_INVALID', `${label}.artifactSize 非法`); sha(v.contentDigest, `${label}.contentDigest`); sha(v.identityDigest, `${label}.identityDigest`); return v; }
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('ROLLBACK_DB_LOCK_REQUIRED', '需要活 lease/assertOwned + lockToken');
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('ROLLBACK_DB_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) fail('ROLLBACK_DB_LOCK_MISMATCH', `${phase} lease operation/purpose 不合`);
}
function deriveVerified({ proof, dataDir }) {
  if (!proof || typeof proof !== 'object') fail('ROLLBACK_DB_PROOF_REQUIRED', '需要 verified marker proof');
  let facts;
  try { facts = assertVerifiedManagedRollbackMarker(proof); }
  catch (error) { if (error?.code) throw error; fail('ROLLBACK_DB_PROOF_INVALID', 'proof 校验失败'); }
  if (!facts || facts.verified !== true || facts.nominalProof !== true) fail('ROLLBACK_DB_PROOF_INVALID', 'proof 非 nominal verified');
  if (facts.dataDir !== dataDir) fail('ROLLBACK_DB_DB_ROOT_MISMATCH', 'verified proof dataDir 与 prepare 参数不一致');
  uuid(facts.instanceId, 'verified.instanceId'); uuid(facts.nonce, 'verified.nonce'); uuid(facts.migrationId, 'verified.migrationId'); uuid(facts.terminalRollbackOperationId, 'verified.terminalRollbackOperationId');
  if (facts.lockPurpose !== 'core-write' && facts.lockPurpose !== 'migration') fail('ROLLBACK_DB_PROOF_INVALID', 'verified lockPurpose 非法');
  sha(facts.markerSha256, 'verified.markerSha256'); sha(facts.bindingSha256, 'verified.bindingSha256'); sha(facts.recordSha256, 'verified.recordSha256');
  exact(facts.old, ['generationId', 'receiptId', 'contentDigest', 'identityDigest'], 'verified.old');
  exact(facts.candidate, ['generationId', 'receiptId', 'contentDigest', 'identityDigest'], 'verified.candidate');
  uuid(facts.old.generationId, 'verified.old.generationId'); uuid(facts.old.receiptId, 'verified.old.receiptId');
  uuid(facts.candidate.generationId, 'verified.candidate.generationId'); uuid(facts.candidate.receiptId, 'verified.candidate.receiptId');
  sha(facts.old.contentDigest, 'verified.old.contentDigest'); sha(facts.old.identityDigest, 'verified.old.identityDigest');
  sha(facts.candidate.contentDigest, 'verified.candidate.contentDigest'); sha(facts.candidate.identityDigest, 'verified.candidate.identityDigest');
  const markerRecord = facts.markerRecord;
  if (!markerRecord || markerRecord.migrationId !== facts.migrationId || markerRecord.recordSha256 !== facts.recordSha256
    || markerRecord.old?.receiptId !== facts.old.receiptId || markerRecord.candidate?.receiptId !== facts.candidate.receiptId) fail('ROLLBACK_DB_PROOF_INVALID', 'markerRecord 与 verified facts 不一致');
  if (!markerRecord.db?.oldReceipt || markerRecord.db.oldReceipt.id !== facts.old.receiptId) fail('ROLLBACK_DB_PROOF_INVALID', 'markerRecord old receipt 缺失');
  return { ...facts, oldReceiptArtifact: markerRecord.db.oldReceipt };
}
export function finalizeManagedRollbackDb({ db, dataDir, proof, locks, lockToken, lock } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') fail('ROLLBACK_DB_REQUIRED', '需要 SQLite db');
  if (typeof dataDir !== 'string' || dataDir.length === 0) fail('ROLLBACK_DB_ROOT_INVALID', 'dataDir 必填');
  exact(lock, ['operationId', 'purpose'], 'lock'); uuid(lock.operationId, 'lock.operationId'); if (!LOCK_PURPOSES.has(lock.purpose)) fail('ROLLBACK_DB_LOCK_FACTS_INVALID', 'lock purpose 非法');
  const verified = deriveVerified({ proof, dataDir });
  if (lock.operationId !== verified.terminalRollbackOperationId) fail('ROLLBACK_DB_OPERATION_MISMATCH', 'lock.operationId 必须等于 verified terminal');
  if (lock.purpose !== verified.lockPurpose) fail('ROLLBACK_DB_PURPOSE_MISMATCH', 'lock.purpose 必须等于 verified lockPurpose');
  assertLease(locks, verified.instanceId, lockToken, lock, 'before');
  const expectedFile=path.join(dataDir,'data','mc001.sqlite');
  const main=db.prepare('PRAGMA database_list').all().find(x=>x.name==='main');
  if (main?.file!==expectedFile || fs.realpathSync(expectedFile)!==expectedFile) fail('ROLLBACK_DB_DB_ROOT_MISMATCH','SQLite main file does not match manager root');
  const initialDbStat=fs.lstatSync(expectedFile);
  if(!initialDbStat.isFile()||initialDbStat.nlink!==1)fail('ROLLBACK_DB_DB_ROOT_MISMATCH','SQLite main identity is unsafe');
  const recheck=()=>{
    revalidateManagedRollbackMarkerCapability(proof,{dataDir,markerSha256:verified.markerSha256},{locks,lockToken});
    const current=fs.lstatSync(expectedFile);
    if(!current.isFile()||current.nlink!==1||current.dev!==initialDbStat.dev||current.ino!==initialDbStat.ino||fs.realpathSync(expectedFile)!==expectedFile) fail('ROLLBACK_DB_DB_ROOT_MISMATCH','SQLite main file drift');
  };
  recheck();
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`SELECT i.id AS i_id,i.state AS i_state,i.deleted_at_ms AS i_deleted,
        m.id AS m_id,m.instance_id AS m_instance,m.state AS m_state,
        t.phase AS t_phase,t.commit_nonce AS t_nonce,t.old_receipt_id AS t_old,t.new_receipt_id AS t_new,t.operation_id AS t_op,
        ar.id AS ar_id,ar.artifact_sha256 AS ar_sha,ar.artifact_size AS ar_size,ar.status AS ar_status,
        EXISTS(SELECT 1 FROM instance_process p WHERE p.instance_id=i.id) AS process_present
      FROM instance i
      LEFT JOIN instance_migration m ON m.id=? AND m.instance_id=i.id
      LEFT JOIN instance_migration_txn t ON t.migration_id=m.id
      LEFT JOIN instance_core_receipt ar ON ar.instance_id=i.id AND ar.status='active'
      WHERE i.id=?`).get(verified.migrationId, verified.instanceId);
    if (!row || !row.i_id) fail('ROLLBACK_DB_INSTANCE_NOT_FOUND', 'instance 不存在');
    if (row.i_deleted !== null || row.i_state !== 'stopped' || row.process_present !== 0) fail('ROLLBACK_DB_INSTANCE_NOT_STOPPED', 'instance 必须 stopped/no-process');
    if (!row.m_id || row.m_instance !== verified.instanceId || row.m_state !== 'prepared') fail('ROLLBACK_DB_MIGRATION_NOT_PREPARED', 'migration 必须 prepared');
    if (row.t_phase !== 'trial_attested' || row.t_nonce !== null) fail('ROLLBACK_DB_TXN_NOT_PRECOMMIT', 'txn 必须 trial_attested/commit_nonce null');
    if (row.t_op !== lock.operationId || row.t_old !== verified.old.receiptId || row.t_new !== verified.candidate.receiptId) fail('ROLLBACK_DB_TXN_BINDING_MISMATCH', 'txn operation/receipts 不匹配 proof');
    if (!row.ar_id || row.ar_status !== 'active' || row.ar_id !== verified.old.receiptId
      || row.ar_sha !== verified.oldReceiptArtifact.artifactSha256 || row.ar_size !== verified.oldReceiptArtifact.artifactSize) fail('ROLLBACK_DB_OLD_ACTIVE_CHANGED', 'old active receipt 已变化');
    const migUpdate = db.prepare(`UPDATE instance_migration SET state='rolled_back',updated_at_ms=? WHERE id=? AND instance_id=? AND state='prepared'`).run(now, verified.migrationId, verified.instanceId);
    if (migUpdate.changes !== 1) fail('ROLLBACK_DB_MIGRATION_CAS_FAILED', 'migration rolled_back CAS 失败');
    const txnUpdate = db.prepare(`UPDATE instance_migration_txn SET phase='rolled_back',updated_at_ms=? WHERE migration_id=? AND phase='trial_attested' AND commit_nonce IS NULL`).run(now, verified.migrationId);
    if (txnUpdate.changes !== 1) fail('ROLLBACK_DB_TXN_CAS_FAILED', 'txn rolled_back CAS 失败');
    const check = db.prepare(`SELECT m.state AS m_state,t.phase AS t_phase,t.commit_nonce AS t_nonce,
        ar.id AS ar_id,ar.artifact_sha256 AS ar_sha,ar.artifact_size AS ar_size,ar.status AS ar_status
      FROM instance_migration m JOIN instance_migration_txn t ON t.migration_id=m.id
      JOIN instance_core_receipt ar ON ar.instance_id=m.instance_id AND ar.status='active'
      WHERE m.id=? AND m.instance_id=?`).get(verified.migrationId, verified.instanceId);
    if (!check || check.m_state !== 'rolled_back' || check.t_phase !== 'rolled_back' || check.t_nonce !== null
      || check.ar_id !== verified.old.receiptId || check.ar_sha !== verified.oldReceiptArtifact.artifactSha256 || check.ar_size !== verified.oldReceiptArtifact.artifactSize || check.ar_status !== 'active') fail('ROLLBACK_DB_POSTCHECK_FAILED', 'rolled_back 后 old receipt/DB 校验失败');
    assertLease(locks, verified.instanceId, lockToken, lock, 'after');
    recheck();
    db.exec('COMMIT');
    return Object.freeze({
      schemaVersion: 1, status: 'rollback_db_finalized', instanceId: verified.instanceId, migrationId: verified.migrationId,
      terminalRollbackOperationId: lock.operationId, markerSha256: verified.markerSha256, bindingSha256: verified.bindingSha256, recordSha256: verified.recordSha256,
      transitions: Object.freeze({ migration: 'prepared->rolled_back', txn: 'trial_attested->rolled_back' }),
      oldReceiptActiveUnchanged: true, noReceiptWrites: true, noWrites: false, noStart: true,
      authorization: false, publicationAuthorized: false, startAuthorized: false, recoveryAuthorized: false,
      startupAuthorized: false, note: 'nominal verifier required; stale/old marker never authorizes startup',
    });
  } catch (error) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
}
