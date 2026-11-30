// R92 private READ-ONLY managed generation DB precommit facts. It reads one
// coherent SQLite snapshot (single joined SELECT) and composes exact durable
// journal identity with one trial_attested pending migration txn. It never
// writes/moves/publishes, never modifies the receipt transaction, and returns
// no authority.
import fs from 'node:fs';
import path from 'node:path';
import { readGenerationIntent, readGenerationPhases } from './new-instance-generation-journal.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const CANDIDATE_RECEIPT_STATUSES = new Set(['superseded', 'revoked']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('GENERATION_DB_BINDING_LOCK_REQUIRED', '需要活 lease');
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('GENERATION_DB_BINDING_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) {
    fail('GENERATION_DB_BINDING_LOCK_MISMATCH', `${phase} lease 与 lock facts 不一致`);
  }
}
function positiveInt(v) { return Number.isInteger(v) && v > 0; }
function readFacts(db, instanceId, migrationId, newReceiptId) {
  const row = db.prepare(`SELECT
      i.id AS i_id, i.state AS i_state, i.root_dir AS i_root, i.core AS i_core,
      i.mc_version AS i_mc_version, i.deleted_at_ms AS i_deleted,
      EXISTS(SELECT 1 FROM instance_process p WHERE p.instance_id=i.id) AS process_present,
      m.id AS m_id, m.instance_id AS m_instance, m.state AS m_state,
      m.from_core AS m_from_core, m.from_mc_version AS m_from_version,
      m.to_core AS m_to_core, m.to_mc_version AS m_to_version,
      t.phase AS t_phase, t.commit_nonce AS t_commit_nonce, t.old_receipt_id AS t_old_receipt,
      t.new_receipt_id AS t_new_receipt, t.artifact_sha256 AS t_artifact_sha,
      t.candidate_jar_sha256 AS t_candidate_sha, t.artifact_size AS t_artifact_size,
      t.operation_id AS t_operation_id, t.target_core AS t_target_core, t.target_version AS t_target_version,
      ar.id AS ar_id, ar.artifact_sha256 AS ar_sha, ar.artifact_size AS ar_size, ar.status AS ar_status,
      pr.id AS pr_id, pr.instance_id AS pr_instance, pr.artifact_sha256 AS pr_sha,
      pr.artifact_size AS pr_size, pr.status AS pr_status, pr.migration_id AS pr_migration,
      pr.superseded_at_ms AS pr_superseded
    FROM instance i
    LEFT JOIN instance_migration m ON m.id=? AND m.instance_id=i.id
    LEFT JOIN instance_migration_txn t ON t.migration_id=m.id
    LEFT JOIN instance_core_receipt ar ON ar.instance_id=i.id AND ar.status='active'
    LEFT JOIN instance_core_receipt pr ON pr.id=?
    WHERE i.id=?`).get(migrationId, newReceiptId, instanceId);
  if (!row || !row.i_id) fail('GENERATION_DB_BINDING_INSTANCE_NOT_FOUND', 'instance 不存在');
  return row;
}
function assertNoAdverseMigration(db, instanceId, migrationId) {
  const rows = db.prepare(`SELECT m.id,m.state,t.phase
    FROM instance_migration m LEFT JOIN instance_migration_txn t ON t.migration_id=m.id
    WHERE m.instance_id=? AND m.id<>?`).all(instanceId, migrationId);
  for (const r of rows) {
    // Only a genuinely rolled-back row with no txn or a matching rolled_back
    // txn is ignorable. Switched/prepared/failed or mismatched rows are adverse.
    if (r.state === 'rolled_back' && (r.phase === null || r.phase === 'rolled_back')) continue;
    fail('GENERATION_DB_BINDING_OTHER_MIGRATION_PRESENT', '存在其他未闭合/不相容 migration');
  }
}

export async function resolveManagedGenerationDbBinding({ db, journalParent, instanceId, nonce, authority, migrationId, locks, lockToken, lock } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('GENERATION_DB_BINDING_DB_REQUIRED', '需要 SQLite db');
  for (const [v, label] of [[instanceId, 'instanceId'], [nonce, 'nonce'], [migrationId, 'migrationId']]) {
    if (typeof v !== 'string' || !UUID_RE.test(v)) fail('GENERATION_DB_BINDING_INVALID', `${label} 必须是 UUID`);
  }
  if (typeof journalParent !== 'string' || !path.isAbsolute(journalParent) || path.normalize(journalParent) !== journalParent) fail('GENERATION_DB_BINDING_INVALID', 'journalParent 必须 canonical 绝对路径');
  if (!lock || !LOCK_PURPOSES.has(lock.purpose) || typeof lock.operationId !== 'string' || !lock.operationId) fail('GENERATION_DB_BINDING_LOCK_FACTS_INVALID', 'lock facts 非法');
  if (!authority || typeof authority !== 'object') fail('GENERATION_DB_BINDING_INTENT_NOT_DURABLE', '需要同进程 durable journal authority');
  assertLease(locks, instanceId, lockToken, lock, 'before');

  const initial = await readGenerationIntent({ journalParent, instanceId, nonce, authority });
  if (initial.durableAuthority !== true) fail('GENERATION_DB_BINDING_INTENT_NOT_DURABLE', 'initial intent 无 durable authority');
  const phases = await readGenerationPhases({ journalParent, instanceId, nonce, authority });
  if (phases.latestPhase !== 'prepared') fail('GENERATION_DB_BINDING_JOURNAL_PHASE_INVALID', 'journal latestPhase 必须 prepared');

  // One read-only snapshot for all DB facts; stable columns, not row counts.
  db.exec('BEGIN');
  try {
    const r = readFacts(db, instanceId, migrationId, initial.intent.newReceiptId);
    assertNoAdverseMigration(db, instanceId, migrationId);
    if (r.i_deleted !== null) fail('GENERATION_DB_BINDING_INSTANCE_STATE_INVALID', 'instance 已删除');
    if (r.i_state !== 'stopped') fail('GENERATION_DB_BINDING_INSTANCE_STATE_INVALID', 'instance 必须 stopped');
    if (r.process_present !== 0) fail('GENERATION_DB_BINDING_PROCESS_PRESENT', 'instance 仍有 process row');
    if (typeof r.i_root !== 'string' || !path.isAbsolute(r.i_root) || path.normalize(r.i_root) !== r.i_root
      || !fs.existsSync(r.i_root) || !fs.lstatSync(r.i_root).isDirectory() || fs.realpathSync(r.i_root) !== r.i_root) {
      fail('GENERATION_DB_BINDING_INSTANCE_ROOT_INVALID', 'instance root 必须是存在的 canonical 目录');
    }
    if (!r.m_id || r.m_instance !== instanceId) fail('GENERATION_DB_BINDING_MIGRATION_NOT_FOUND', 'migration 不存在/不属于该实例');
    if (r.m_state !== 'prepared') fail('GENERATION_DB_BINDING_MIGRATION_STATE_INVALID', 'migration 必须 prepared');
    if (r.i_core !== r.m_from_core || r.i_mc_version !== r.m_from_version) fail('GENERATION_DB_BINDING_METADATA_MISMATCH', 'instance core/version 不匹配 migration from');
    if (!r.t_phase) fail('GENERATION_DB_BINDING_TXN_MISSING', 'pending txn 缺失');
    if (r.t_phase !== 'trial_attested') fail('GENERATION_DB_BINDING_TXN_STATE_INVALID', 'txn phase 必须 trial_attested');
    if (r.t_commit_nonce !== null) fail('GENERATION_DB_BINDING_COMMIT_NONCE_RESERVED', 'commit_nonce 必须仍为 null');
    if (r.t_operation_id !== lock.operationId) fail('GENERATION_DB_BINDING_OPERATION_MISMATCH', 'txn.operation_id 必须精确等于 lock.operationId');
    if (r.t_old_receipt !== initial.intent.oldReceiptId) fail('GENERATION_DB_BINDING_OLD_RECEIPT_ID_MISMATCH', 'old receipt id 不匹配 journal');
    if (r.t_new_receipt !== initial.intent.newReceiptId) fail('GENERATION_DB_BINDING_NEW_RECEIPT_ID_MISMATCH', 'new receipt id 不匹配 journal');
    if (!SHA_RE.test(String(r.t_artifact_sha ?? '')) || !SHA_RE.test(String(r.t_candidate_sha ?? ''))
      || r.t_artifact_sha !== r.t_candidate_sha) fail('GENERATION_DB_BINDING_NEW_HASH_MISMATCH', 'new proposed candidate/artifact hash 不一致');
    if (!positiveInt(r.t_artifact_size)) fail('GENERATION_DB_BINDING_NEW_SIZE_INVALID', 'new artifact size 必须正整数');
    if (r.t_target_core !== r.m_to_core || r.t_target_version !== r.m_to_version) fail('GENERATION_DB_BINDING_TARGET_MISMATCH', 'txn target 不匹配 migration to');
    const ar = { id: r.ar_id, sha: r.ar_sha, size: r.ar_size, status: r.ar_status };
    if (!ar.id || ar.status !== 'active') fail('GENERATION_DB_BINDING_OLD_RECEIPT_INVALID', 'active receipt 缺失/非 active');
    if (ar.id !== initial.intent.oldReceiptId) fail('GENERATION_DB_BINDING_OLD_RECEIPT_ID_MISMATCH', 'active old receipt 不匹配 journal');
    if (!SHA_RE.test(String(ar.sha ?? '')) || !positiveInt(ar.size)) fail('GENERATION_DB_BINDING_OLD_RECEIPT_INVALID', 'old receipt hash/size 非法');
    const proposed = r.pr_id ? { id: r.pr_id, instance: r.pr_instance, sha: r.pr_sha, size: r.pr_size, status: r.pr_status, migration: r.pr_migration, superseded: r.pr_superseded } : null;
    if (proposed) {
      if (proposed.instance !== instanceId || proposed.sha !== r.t_artifact_sha || proposed.size !== r.t_artifact_size
        || !CANDIDATE_RECEIPT_STATUSES.has(proposed.status) || proposed.migration !== migrationId || proposed.superseded === null) {
        fail('GENERATION_DB_BINDING_NEW_RECEIPT_ROW_INVALID', 'new proposed receipt row 不一致/已发布');
      }
    }
    assertLease(locks, instanceId, lockToken, lock, 'after');
    db.exec('COMMIT');
    return Object.freeze({
      schemaVersion: 1, status: 'managed_db_precommit_facts',
      instanceId, migrationId,
      journal: Object.freeze({
        nonce: initial.intent.nonce,
        oldGenerationId: initial.intent.oldGenerationId, newGenerationId: initial.intent.newGenerationId,
        oldReceiptId: initial.intent.oldReceiptId, newReceiptId: initial.intent.newReceiptId,
        latestPhase: phases.latestPhase, intentSha256: initial.intentSha256, durableAuthority: true,
      }),
      db: Object.freeze({
        migrationState: r.m_state, txnPhase: r.t_phase, commitNonce: r.t_commit_nonce,
        oldReceipt: Object.freeze({ id: ar.id, artifactSha256: ar.sha, artifactSize: ar.size }),
        newReceipt: Object.freeze({ id: initial.intent.newReceiptId, artifactSha256: r.t_artifact_sha, artifactSize: r.t_artifact_size, rowPresent: proposed !== null }),
        processRows: 0,
      }),
      checks: Object.freeze({
        journalDurable: true, journalPrepared: true, stopped: true, noProcess: true,
        commitNonceReservedNull: true, operationLockExact: true, uniqueOpenMigration: true,
        oldReceiptMatch: true, newProposedIdHashMatch: true, metadataMatch: true,
        migrationPrepared: true, txnTrialAttested: true,
      }),
      lock: Object.freeze({ operationId: lock.operationId, purpose: lock.purpose }),
      rootDirPresent: true,
      dbTransaction: 'read-only-single-select',
      noWrites: true, authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
    });
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}
