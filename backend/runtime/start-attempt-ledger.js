// R114 private single-use start-attempt ledger. It records only prepared/claimed
// markers under a live `start` lease. It does not launch, decide eligibility,
// write receipts/migrations, or consume any startup gate.
import { randomUUID } from 'node:crypto';
import { readFirstLaunchConfigEvidence } from './first-launch-config-evidence-store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PURPOSE = 'start';
const SHA_RE = /^[0-9a-f]{64}$/;
const CONFIG_EVIDENCE_VERSION = 1;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('START_ATTEMPT_INVALID', `${label} 必须 UUID`); }
function shaValue(v,label){if(typeof v!=='string'||!SHA_RE.test(v))fail('START_ATTEMPT_INVALID',`${label} 必须 64hex`);return v;}
function nowValue(now) { if (typeof now !== 'function') fail('START_ATTEMPT_INVALID', 'now 必须 function'); const v = now(); if (!Number.isInteger(v) || v <= 0) fail('START_ATTEMPT_INVALID', 'now 非法'); return v; }
function assertStartLease(locks, instanceId, lockToken) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof lockToken !== 'string' || !lockToken) fail('START_ATTEMPT_LOCK_REQUIRED', '需要 live start lease');
  let details;
  try { details = locks.assertOwned(instanceId, lockToken, { purpose: PURPOSE }); }
  catch { fail('START_ATTEMPT_LOCK_LOST', 'start lease 不可用'); }
  if (!details || details.holderPurpose !== PURPOSE || typeof details.holderOperationId !== 'string' || !details.holderOperationId) fail('START_ATTEMPT_LOCK_INVALID', 'start lease holder 非法');
  return details.holderOperationId;
}
function mapRow(r) {
  return Object.freeze({
    attemptId: r.id, instanceId: r.instance_id, migrationId: r.migration_id, configEvidenceSha256: r.config_evidence_sha256, configEvidenceVersion: r.config_evidence_version, operationId: r.operation_id,
    state: r.state, preparedAtMs: r.prepared_at_ms, claimedAtMs: r.claimed_at_ms ?? null,
  });
}

function assertCurrentInputs(db, instanceId, migrationId, configEvidenceSha256) {
  const instance = db.prepare('SELECT id,state,deleted_at_ms FROM instance WHERE id=?').get(instanceId);
  if (!instance || instance.deleted_at_ms !== null) fail('START_ATTEMPT_INSTANCE_MISSING', 'instance 不存在');
  if (instance.state !== 'stopped') fail('START_ATTEMPT_INSTANCE_NOT_STOPPED', 'instance 必须 stopped');
  if (db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(instanceId).c !== 0) fail('START_ATTEMPT_PROCESS_PRESENT', 'instance 仍有 process row');
  const migration = db.prepare('SELECT id,instance_id,state FROM instance_migration WHERE id=?').get(migrationId);
  if (!migration) fail('START_ATTEMPT_MIGRATION_MISSING', 'migration 不存在');
  if (migration.instance_id !== instanceId) fail('START_ATTEMPT_MIGRATION_INSTANCE_MISMATCH', 'migration 不属于该 instance');
  if (migration.state !== 'switched') fail('START_ATTEMPT_MIGRATION_NOT_SWITCHED', 'migration 必须 switched');
  const txn = db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
  if (!txn || txn.phase !== 'receipt_committed') fail('START_ATTEMPT_TXN_NOT_COMMITTED', 'txn 必须 receipt_committed');
  let configEvidence;
  try { configEvidence = readFirstLaunchConfigEvidence({ db, migrationId }); }
  catch { fail('START_ATTEMPT_CONFIG_EVIDENCE_REQUIRED', 'canonical first-launch config evidence 必须存在'); }
  if (configEvidence.record.schemaVersion !== CONFIG_EVIDENCE_VERSION) fail('START_ATTEMPT_CONFIG_EVIDENCE_VERSION_MISMATCH', 'config evidence schemaVersion 非 locked DTO');
  if (configEvidence.record.instanceId !== instanceId || configEvidence.record.migrationId !== migrationId) fail('START_ATTEMPT_CONFIG_EVIDENCE_IDENTITY_MISMATCH', 'evidence instance/migration 不一致');
  if (configEvidence.payloadSha256 !== configEvidenceSha256) fail('START_ATTEMPT_CONFIG_EVIDENCE_MISMATCH', 'configEvidenceSha256 与 canonical evidence 不一致');
}

export function prepareStartAttempt(args) { return prepare(args, false); }

function prepare({ db, instanceId, migrationId, configEvidenceSha256, locks, lockToken, attemptId = randomUUID(), now = Date.now } = {}, nested) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') fail('START_ATTEMPT_DB_REQUIRED', '需要 SQLite db');
  uuid(instanceId, 'instanceId'); uuid(migrationId, 'migrationId'); shaValue(configEvidenceSha256, 'configEvidenceSha256'); uuid(attemptId, 'attemptId');
  const at = nowValue(now);
  const operationId = assertStartLease(locks, instanceId, lockToken);
  if (!nested) db.exec('BEGIN IMMEDIATE');
  try {
    assertCurrentInputs(db, instanceId, migrationId, configEvidenceSha256);
    if (db.prepare('SELECT 1 FROM instance_start_attempt WHERE migration_id=?').get(migrationId)) fail('START_ATTEMPT_MIGRATION_EXISTS', '该 migration 已有 once-ever start attempt');
    const existing = db.prepare('SELECT id FROM instance_start_attempt WHERE instance_id=? AND operation_id=?').get(instanceId, operationId);
    if (existing) fail('START_ATTEMPT_ALREADY_PREPARED', '同 start operation 已有 attempt');
    const ins = db.prepare('INSERT INTO instance_start_attempt (id,instance_id,migration_id,config_evidence_sha256,config_evidence_version,operation_id,state,prepared_at_ms,claimed_at_ms) VALUES (?,?,?,?,?,?,?,?,NULL)').run(attemptId, instanceId, migrationId, configEvidenceSha256, CONFIG_EVIDENCE_VERSION, operationId, 'prepared', at);
    if (ins.changes !== 1) fail('START_ATTEMPT_INSERT_FAILED', 'insert 未生效');
    assertStartLease(locks, instanceId, lockToken);
    const row = db.prepare('SELECT * FROM instance_start_attempt WHERE id=?').get(attemptId);
    if (!nested) db.exec('COMMIT');
    return mapRow(row);
  } catch (error) { try { if (!nested) db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
}

export function claimStartAttempt(args) { return claim(args, false); }

function claim({ db, instanceId, migrationId, configEvidenceSha256, attemptId, locks, lockToken, now = Date.now } = {}, nested) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') fail('START_ATTEMPT_DB_REQUIRED', '需要 SQLite db');
  uuid(instanceId, 'instanceId'); uuid(migrationId, 'migrationId'); shaValue(configEvidenceSha256, 'configEvidenceSha256'); uuid(attemptId, 'attemptId');
  const at = nowValue(now);
  const operationId = assertStartLease(locks, instanceId, lockToken);
  if (!nested) db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM instance_start_attempt WHERE id=? AND instance_id=?').get(attemptId, instanceId);
    if (!row) fail('START_ATTEMPT_NOT_FOUND', 'attempt 不存在');
    if (row.migration_id !== migrationId || row.config_evidence_sha256 !== configEvidenceSha256 || row.config_evidence_version !== CONFIG_EVIDENCE_VERSION) fail('START_ATTEMPT_EVIDENCE_MISMATCH', 'attempt migration/config evidence/version 不匹配');
    if (row.operation_id !== operationId) fail('START_ATTEMPT_OPERATION_MISMATCH', 'attempt 不属于当前 start operation');
    if (row.state !== 'prepared') fail('START_ATTEMPT_ALREADY_CLAIMED', 'attempt 已不是 prepared');
    assertCurrentInputs(db, instanceId, migrationId, configEvidenceSha256);
    const upd = db.prepare("UPDATE instance_start_attempt SET state='claimed',claimed_at_ms=? WHERE id=? AND instance_id=? AND operation_id=? AND state='prepared'").run(at, attemptId, instanceId, operationId);
    if (upd.changes !== 1) fail('START_ATTEMPT_CAS_FAILED', 'claim CAS 失败');
    assertStartLease(locks, instanceId, lockToken);
    const claimed = db.prepare('SELECT * FROM instance_start_attempt WHERE id=?').get(attemptId);
    if (!nested) db.exec('COMMIT');
    return mapRow(claimed);
  } catch (error) { try { if (!nested) db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
}

export function reserveFirstGenerationLaunch(args, runId) {
  const { db, instanceId, migrationId } = args;
  db.exec('BEGIN IMMEDIATE');
  try {
    const { attemptId } = prepare(args, true);
    claim({ ...args, attemptId }, true);
    db.prepare(`INSERT INTO instance_generation_launch
      (migration_id,instance_id,attempt_id,run_id,state,owner_pid)
      VALUES (?,?,?,?,'reserved',?)`).run(migrationId, instanceId, attemptId, runId, process.pid);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
