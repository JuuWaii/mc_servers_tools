// R97 private COLD detector for terminal rollback SQL. It opens the manager
// SQLite file read-only (or uses the caller's canonical readonly binding only
// for plan facts), performs no writes, and never authorizes startup. It checks
// stopped/no-process, journal predecessor, active old/candidate inactive,
// migration+txn rolled_back, operation match and equal terminal timestamps.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { validateGenerationBindingRecord } from './generation-binding-record-codec.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const PREDECESSOR_PHASES = new Set(['old_moved', 'new_installed']);
const CANDIDATE_STATUSES = new Set(['superseded', 'revoked']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('ROLLBACK_TERMINAL_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('ROLLBACK_TERMINAL_INVALID', `${label} sha256 非法`); }
function canonicalDir(dir, label) { let st; try { st = fs.lstatSync(dir); } catch { fail('ROLLBACK_TERMINAL_PATH_UNSAFE', `${label} 不存在`); } if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('ROLLBACK_TERMINAL_PATH_UNSAFE', `${label} 必须是 canonical 真实目录`); return st; }
function positiveInt(v, label) { if (!Number.isInteger(v) || v <= 0) fail('ROLLBACK_TERMINAL_INVALID', `${label} 必须正整数`); }

export async function detectManagedRollbackTerminalDb({ dataDir, binding, instanceId, nonce } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir) fail('ROLLBACK_TERMINAL_PATH_UNSAFE', 'dataDir 必须 canonical');
  const dataSt = canonicalDir(dataDir, 'dataDir');
  try { validateGenerationBindingRecord({ record: binding }); } catch (e) { fail('ROLLBACK_TERMINAL_BINDING_INVALID', 'binding 非 canonical'); }
  const record = binding;
  const plan = record.envelope.plan;
  const expectedInstance = instanceId ?? plan.instanceId;
  const expectedNonce = nonce ?? plan.nonce;
  uuid(expectedInstance, 'instanceId'); uuid(expectedNonce, 'nonce');
  if (plan.instanceId !== expectedInstance || plan.nonce !== expectedNonce) fail('ROLLBACK_TERMINAL_BINDING_PAIR_MISMATCH', 'binding plan 与 instance/nonce 不一致');
  const journal = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId: expectedInstance, nonce: expectedNonce });
  if (!PREDECESSOR_PHASES.has(journal.latestPhase)) fail('ROLLBACK_TERMINAL_JOURNAL_PREDECESSOR_INVALID', 'journal latestPhase 必须 old_moved/new_installed');
  if (journal.intentSha256 !== binding.intentSha256) fail('ROLLBACK_TERMINAL_JOURNAL_INTENT_MISMATCH', 'journal intent SHA 与 binding 不一致');
  for (const k of ['oldGenerationId','newGenerationId','oldReceiptId','newReceiptId']) if (journal.intent[k]!==plan[k]) fail('ROLLBACK_TERMINAL_JOURNAL_PLAN_MISMATCH','journal identity mismatch');
  const journalTail = journal.phases.length ? journal.phases[journal.phases.length - 1].sha256 : journal.intentSha256;
  const dbFile = path.join(dataDir, 'data', 'mc001.sqlite');
  let dbSt; const before = canonicalDir(path.join(dataDir, 'data'), 'db parent');
  try { dbSt = fs.lstatSync(dbFile); } catch { fail('ROLLBACK_TERMINAL_DB_UNSAFE', 'db 文件不存在'); }
  if (!dbSt.isFile() || dbSt.isSymbolicLink() || dbSt.nlink !== 1 || fs.realpathSync(dbFile) !== dbFile) fail('ROLLBACK_TERMINAL_DB_UNSAFE', 'db 文件不安全');
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON');
    const q = db.prepare('PRAGMA query_only').get(); if (Number(q?.query_only) !== 1) fail('ROLLBACK_TERMINAL_DB_NOT_READONLY', 'DB 必须 readOnly');
    const row = db.prepare(`SELECT i.id AS i_id,i.root_dir AS i_root,i.state AS i_state,i.deleted_at_ms AS i_deleted,i.core,i.mc_version,
        m.id AS m_id,m.instance_id AS m_instance,m.state AS m_state,m.updated_at_ms AS m_updated,m.from_core,m.from_mc_version,
        t.phase AS t_phase,t.commit_nonce AS t_nonce,t.operation_id AS t_op,t.updated_at_ms AS t_updated,
        t.old_receipt_id AS t_old,t.new_receipt_id AS t_new,
        ar.id AS ar_id,ar.artifact_sha256 AS ar_sha,ar.artifact_size AS ar_size,ar.status AS ar_status,
        pr.id AS pr_id,pr.status AS pr_status,pr.superseded_at_ms AS pr_updated,
        EXISTS(SELECT 1 FROM instance_process p WHERE p.instance_id=i.id) AS process_present
      FROM instance i
      LEFT JOIN instance_migration m ON m.id=? AND m.instance_id=i.id
      LEFT JOIN instance_migration_txn t ON t.migration_id=m.id
      LEFT JOIN instance_core_receipt ar ON ar.instance_id=i.id AND ar.status='active'
      LEFT JOIN instance_core_receipt pr ON pr.id=t.new_receipt_id
      WHERE i.id=?`).get(record.migrationId, expectedInstance);
    if (!row || !row.i_id) fail('ROLLBACK_TERMINAL_DB_INSTANCE_NOT_FOUND', 'instance 不存在');
    if (row.i_deleted !== null || row.i_state !== 'stopped' || row.process_present !== 0) fail('ROLLBACK_TERMINAL_INSTANCE_NOT_STOPPED', 'instance 必须 stopped/no-process');
    if (row.i_root !== path.join(dataDir, 'instances', expectedInstance)) fail('ROLLBACK_TERMINAL_DB_ROOT_MISMATCH', 'instance root 不是 manager 默认根');
    if (!row.m_id || row.m_instance !== expectedInstance || row.m_state !== 'rolled_back') fail('ROLLBACK_TERMINAL_MIGRATION_NOT_ROLLED_BACK', 'migration 必须 rolled_back');
    if (row.core!==row.from_core||row.mc_version!==row.from_mc_version) fail('ROLLBACK_TERMINAL_OLD_METADATA_MISMATCH','instance metadata is not old');
    if (row.t_phase !== 'rolled_back' || row.t_nonce !== null) fail('ROLLBACK_TERMINAL_TXN_NOT_ROLLED_BACK', 'txn 必须 rolled_back/commit_nonce null');
    if (row.t_op !== plan.lock.operationId) fail('ROLLBACK_TERMINAL_OPERATION_MISMATCH', 'operation 不匹配 plan.lock');
    if (row.t_old !== plan.oldReceiptId || row.t_new !== plan.newReceiptId) fail('ROLLBACK_TERMINAL_RECEIPT_IDS_MISMATCH', 'txn receipt IDs 不匹配 plan');
    if (!row.ar_id || row.ar_status !== 'active' || row.ar_id !== plan.oldReceiptId) fail('ROLLBACK_TERMINAL_OLD_NOT_ACTIVE', 'old receipt 必须 active');
    if (!row.ar_sha || row.ar_sha !== plan.oldArtifactSha256 || row.ar_size !== plan.oldArtifactSize) fail('ROLLBACK_TERMINAL_OLD_RECEIPT_MISMATCH', 'old active receipt artifact 不匹配');
    if (row.pr_id && row.pr_status === 'active') fail('ROLLBACK_TERMINAL_CANDIDATE_ACTIVE', 'candidate receipt 不能 active');
    if (row.pr_id && (!CANDIDATE_STATUSES.has(row.pr_status) || !Number.isSafeInteger(row.pr_updated) || row.pr_updated<=0)) fail('ROLLBACK_TERMINAL_CANDIDATE_ROW_INVALID', 'candidate receipt row status/时间非法');
    positiveInt(row.m_updated, 'migration.updated_at_ms'); positiveInt(row.t_updated, 'txn.updated_at_ms');
    if (row.m_updated !== row.t_updated) fail('ROLLBACK_TERMINAL_FINALIZED_TIMESTAMP_MISMATCH', 'migration/txn terminal timestamp 必须 equal');
    const after = fs.lstatSync(dbFile);
    if (after.dev !== dbSt.dev || after.ino !== dbSt.ino || after.size !== dbSt.size || after.mtimeMs !== dbSt.mtimeMs) fail('ROLLBACK_TERMINAL_DB_DRIFT', 'DB 在检测期间变化');
    const dataAfter = fs.lstatSync(dataDir); if (dataAfter.dev !== dataSt.dev || dataAfter.ino !== dataSt.ino) fail('ROLLBACK_TERMINAL_DB_DRIFT', 'dataDir 在检测期间变化');
    return Object.freeze({
      schemaVersion: 1, status: 'rollback_terminal_db_observed', terminal: true,
      classification: 'rollback_terminal_sql', instanceId: expectedInstance, nonce: expectedNonce, migrationId: record.migrationId,
      terminalRollbackOperationId: plan.lock.operationId,
      journal: Object.freeze({ latestPhase: journal.latestPhase, lastPhaseSha256: journalTail, intentSha256: journal.intentSha256 }),
      db: Object.freeze({ migrationState: 'rolled_back', txnPhase: 'rolled_back', commitNonce: null, finalizedAtMs: row.m_updated,
        oldReceiptActive: true, candidateActive: false, processRows: 0 }),
      binding: Object.freeze({ recordSha256: binding.envelope?.payloadDigest ?? null, migrationId: record.migrationId }),
      snapshotOnly: true, noWrites: true, authorization: false, publicationAuthorized: false, startAuthorized: false,
      startupAuthorized: false, recoveryAuthorized: false,
      note: 'cold SQL detection only; not gate/startup authorization',
    });
  } finally { db.close(); }
}
