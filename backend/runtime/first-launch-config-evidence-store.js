// R112 private immutable SQLite binding for first-launch config completion
// evidence. It writes exactly one immutable row; it never mutates config files,
// never starts anything, and never authorizes start/publication.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  decodeFirstLaunchConfigEvidence,
  encodeFirstLaunchConfigEvidence,
  validateFirstLaunchConfigEvidence,
} from './first-launch-config-evidence-codec.js';
import { decodeGenerationForwardEvidence } from './generation-forward-evidence-codec.js';
import { readGenerationPhases } from './new-instance-generation-journal.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_ID_INVALID', `${label} 必须是 UUID`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_SHA_INVALID', `${label} sha256 非法`); }
function canonicalDir(dir, label) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || path.normalize(dir) !== dir || dir.includes('\0')) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PATH_INVALID', `${label} 必须 canonical 绝对路径`);
  let st; try { st = fs.lstatSync(dir); } catch { fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PATH_INVALID', `${label} 不存在`); }
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PATH_INVALID', `${label} 不安全`);
  return dir;
}
function deepFreeze(v) { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }
function sameDir(a, b) { return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode); }
function assertDbMain(db, dataDir) {
  const expected = path.join(dataDir, 'data', 'mc001.sqlite');
  const main = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main');
  if (!main || typeof main.file !== 'string' || !main.file) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_IDENTITY_MISMATCH', 'main DB 无物理文件');
  let real; try { real = fs.realpathSync(main.file); } catch { fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_IDENTITY_MISMATCH', 'main DB 不可解析'); }
  if (real !== expected) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_IDENTITY_MISMATCH', 'main DB 不是 dataDir canonical db');
  let st; try { st = fs.lstatSync(expected); } catch { fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_IDENTITY_MISMATCH', 'main DB 不存在'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_IDENTITY_MISMATCH', 'main DB 不是 regular single-link');
  return { path: expected, dev: st.dev, ino: st.ino, size: st.size };
}
function rootFacts(root) {
  const st = fs.lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(root) !== root) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_ROOT_UNSAFE', 'instance root 不安全');
  return { dev: st.dev, ino: st.ino, mode: st.mode };
}
function assertLease(db, locks, instanceId, lockToken, originalOperationId, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof lockToken !== 'string' || !lockToken) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LEASE_REQUIRED', '需要 live lease/lockToken');
  const lock = db.prepare('SELECT instance_id,purpose,owner_token,operation_id FROM instance_operation_lock WHERE instance_id=?').get(instanceId);
  if (!lock || lock.owner_token !== lockToken || !LOCK_PURPOSES.has(lock.purpose) || lock.operation_id !== originalOperationId) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LEASE_MISMATCH', `${phase} DB lock 不匹配`);
  let details; try { details = locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose }); } catch { fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LEASE_LOST', `${phase} lease 丢失`); }
  if (!details || details.holderOperationId !== originalOperationId || details.holderPurpose !== lock.purpose) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LEASE_MISMATCH', `${phase} holder 不匹配`);
  return lock;
}
function rowFacts(row) {
  return {
    evidenceId: row.evidence_id, migrationId: row.migration_id, instanceId: row.instance_id, nonce: row.nonce,
    originalOperationId: row.original_operation_id, forwardEvidenceSha256: row.forward_evidence_sha256,
    phaseTailSha256: row.phase_tail_sha256, sourceConfigSha256: row.source_config_sha256, sourceConfigSize: row.source_config_size,
    trialConfigSha256: row.trial_config_sha256, trialConfigSize: row.trial_config_size, targetConfigSha256: row.target_config_sha256, targetConfigSize: row.target_config_size,
    nonConfigDigest: row.non_config_digest, payloadSha256: row.payload_sha256, createdAtMs: row.created_at_ms,
  };
}
function assertRowColumns(record, row, digest) {
  const f = rowFacts(row);
  if (f.evidenceId !== record.evidenceId || f.migrationId !== record.migrationId || f.instanceId !== record.instanceId || f.nonce !== record.nonce
    || f.originalOperationId !== record.originalOperationId || f.forwardEvidenceSha256 !== record.forwardEvidenceSha256
    || f.phaseTailSha256 !== record.journal.phaseTailSha256 || f.sourceConfigSha256 !== record.configs.sourceSha256 || f.sourceConfigSize !== record.configs.sourceSize
    || f.trialConfigSha256 !== record.configs.trialSha256 || f.trialConfigSize !== record.configs.trialSize
    || f.targetConfigSha256 !== record.configs.targetSha256 || f.targetConfigSize !== record.configs.targetSize
    || f.nonConfigDigest !== record.nonConfigDigest || f.payloadSha256 !== digest || f.createdAtMs !== record.createdAtMs) {
    fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_COLUMN_MISMATCH', 'SQLite columns 与 payload 不一致');
  }
}

export async function persistFirstLaunchConfigEvidence({ db, dataDir, evidence, locks, lockToken } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_REQUIRED', '需要 SQLite db');
  const data = canonicalDir(dataDir, 'dataDir');
  const valid = validateFirstLaunchConfigEvidence(evidence);
  if (valid.authorization || valid.startAuthorized || valid.publicationAuthorized) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_AUTH_FORBIDDEN', 'codec 不得授权');
  const record = valid.record;
  uuid(record.evidenceId, 'evidenceId'); uuid(record.instanceId, 'instanceId'); uuid(record.migrationId, 'migrationId'); uuid(record.nonce, 'nonce'); uuid(record.originalOperationId, 'originalOperationId');
  const encoded = encodeFirstLaunchConfigEvidence(record);
  if (encoded.bytes.length > 8192) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LIMIT', 'payload 超限');

  // Actual journal: db_committed tail must be exactly the evidence's phase tail.
  const journal = await readGenerationPhases({ journalParent: path.join(data, 'generation-journal'), instanceId: record.instanceId, nonce: record.nonce });
  if (journal.latestPhase !== 'db_committed') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PHASE_MISMATCH', 'journal 不是 db_committed');
  if (journal.intent?.instanceId !== record.instanceId || journal.intent?.nonce !== record.nonce) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_JOURNAL_MISMATCH', 'journal intent 不匹配');
  const tail = journal.phases[journal.phases.length - 1]?.sha256;
  if (tail !== record.journal.phaseTailSha256) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PHASE_MISMATCH', 'journal phase tail 不匹配');
  const predecessor = journal.phases[journal.phases.length - 2];
  if (!predecessor || predecessor.phase !== 'new_installed') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PREDECESSOR_MISMATCH', 'db_committed predecessor 不是 new_installed');
  if (journal.phases[journal.phases.length - 1]?.previousSha256 !== predecessor.sha256) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PHASE_CHAIN_MISMATCH', 'db_committed previous sha 不匹配');

  // Actual forward evidence row and exact digest.
  const forward = db.prepare('SELECT payload_json,payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(record.migrationId);
  if (!forward) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_FORWARD_EVIDENCE_MISSING', 'forward evidence row 缺失');
  if (forward.payload_sha256 !== record.forwardEvidenceSha256) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_FORWARD_DIGEST_MISMATCH', 'forward evidence digest 不匹配');
  let forwardDecoded;
  try {
    forwardDecoded = decodeGenerationForwardEvidence(forward.payload_json, {
      expectedInstanceId: record.instanceId, expectedMigrationId: record.migrationId, expectedNonce: record.nonce,
      expectedOriginalOperationId: record.originalOperationId,
    });
  } catch (e) { if (e?.code) throw e; fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_FORWARD_DECODE_FAILED', 'forward evidence 解码失败'); }
  if (forwardDecoded.digest !== record.forwardEvidenceSha256) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_FORWARD_DIGEST_MISMATCH', 'forward evidence decoded digest 不匹配');
  if (forwardDecoded.record.phaseTailSha256 !== predecessor.sha256) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_FORWARD_PHASE_TAIL_MISMATCH', 'forward evidence phaseTail 不等于 new_installed predecessor');
  const forwardPre = { payloadJson: forward.payload_json, payloadSha256: forward.payload_sha256 };

  const dbBefore = assertDbMain(db, data);
  // Same real original lease before any write.
  assertLease(db, locks, record.instanceId, lockToken, record.originalOperationId, 'before');

  db.exec('BEGIN IMMEDIATE');
  try {
    const instance = db.prepare('SELECT id,state,deleted_at_ms,root_dir FROM instance WHERE id=?').get(record.instanceId);
    if (!instance || instance.deleted_at_ms !== null) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_INSTANCE_INVALID', 'instance 不存在/已删除');
    if (instance.state !== 'stopped') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_INSTANCE_NOT_STOPPED', 'instance 不是 stopped');
    if (db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(record.instanceId)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_PROCESS_PRESENT', 'instance 仍有 process row');
    const expectedRoot = path.join(data, 'instances', record.instanceId);
    if (instance.root_dir !== expectedRoot) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_ROOT_MISMATCH', 'instance root 不是 dataDir/instances/id');
    const root = canonicalDir(instance.root_dir, 'instance root');
    if (!sameDir(rootFacts(root), record.root)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_ROOT_MISMATCH', 'root facts 不匹配', { actual: rootFacts(root), expected: record.root });
    const migration = db.prepare('SELECT id,instance_id,state FROM instance_migration WHERE id=?').get(record.migrationId);
    if (!migration || migration.instance_id !== record.instanceId || migration.state !== 'switched') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_MIGRATION_INVALID', 'migration 不是本实例 switched');
    const txn = db.prepare('SELECT phase,operation_id,commit_nonce FROM instance_migration_txn WHERE migration_id=?').get(record.migrationId);
    if (!txn || txn.phase !== 'receipt_committed' || txn.operation_id !== record.originalOperationId || txn.commit_nonce !== record.nonce) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_TXN_INVALID', 'txn terminal/op/nonce 不匹配');
    assertLease(db, locks, record.instanceId, lockToken, record.originalOperationId, 'in-transaction');
    const forwardNow = db.prepare('SELECT payload_json,payload_sha256 FROM instance_migration_forward_evidence WHERE migration_id=?').get(record.migrationId);
    if (!forwardNow || forwardNow.payload_json !== forwardPre.payloadJson || forwardNow.payload_sha256 !== forwardPre.payloadSha256) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_FORWARD_ROW_CHANGED', 'pre-read forward evidence 在 txn 内变化');
    const dbNow = assertDbMain(db, data);
    if (dbNow.dev !== dbBefore.dev || dbNow.ino !== dbBefore.ino || dbNow.size !== dbBefore.size) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_IDENTITY_MISMATCH', 'main DB identity 在 txn 内变化');
    const existing = db.prepare('SELECT * FROM instance_migration_first_launch_config_evidence WHERE migration_id=? OR evidence_id=?').get(record.migrationId, record.evidenceId);
    if (existing) {
      if (existing.evidence_id !== record.evidenceId || existing.payload_sha256 !== encoded.digest || existing.payload_json !== encoded.text) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_IMMUTABLE', '已存在不同 evidence');
      assertRowColumns(record, existing, encoded.digest);
      db.exec('COMMIT');
      return deepFreeze({ status: 'first_launch_config_evidence_already_persisted', evidenceId: record.evidenceId, migrationId: record.migrationId, payloadSha256: encoded.digest, inserted: false, privateObservation: true, placeholder: true, callerFactsUnverified: true, authorization: false, startAuthorized: false, publicationAuthorized: false });
    }
    db.prepare(`INSERT INTO instance_migration_first_launch_config_evidence
      (evidence_id,migration_id,instance_id,nonce,original_operation_id,forward_evidence_sha256,phase_tail_sha256,
       source_config_sha256,source_config_size,trial_config_sha256,trial_config_size,target_config_sha256,target_config_size,non_config_digest,payload_json,payload_sha256,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      record.evidenceId, record.migrationId, record.instanceId, record.nonce, record.originalOperationId,
      record.forwardEvidenceSha256, record.journal.phaseTailSha256, record.configs.sourceSha256, record.configs.sourceSize,
      record.configs.trialSha256, record.configs.trialSize, record.configs.targetSha256, record.configs.targetSize,
      record.nonConfigDigest, encoded.text, encoded.digest, record.createdAtMs,
    );
    const readback = db.prepare('SELECT * FROM instance_migration_first_launch_config_evidence WHERE migration_id=?').get(record.migrationId);
    if (!readback || readback.payload_json !== encoded.text || readback.payload_sha256 !== encoded.digest) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_READBACK_FAILED', 'readback 不一致');
    assertRowColumns(record, readback, encoded.digest);
    assertLease(db, locks, record.instanceId, lockToken, record.originalOperationId, 'after-insert');
    db.exec('COMMIT');
    return deepFreeze({ status: 'first_launch_config_evidence_persisted', evidenceId: record.evidenceId, migrationId: record.migrationId, payloadSha256: encoded.digest, inserted: true, privateObservation: true, placeholder: true, callerFactsUnverified: true, authorization: false, startAuthorized: false, publicationAuthorized: false });
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function readFirstLaunchConfigEvidence({ db, migrationId } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DB_REQUIRED', '需要 SQLite db');
  uuid(migrationId, 'migrationId');
  let row;
  try { row = db.prepare('SELECT * FROM instance_migration_first_launch_config_evidence WHERE migration_id=?').get(migrationId); }
  catch { fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_TABLE_UNAVAILABLE', 'evidence table 不可用'); }
  if (!row) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_NOT_FOUND', 'evidence 不存在');
  let decoded;
  try { decoded = decodeFirstLaunchConfigEvidence(row.payload_json, { expectedEvidenceId: row.evidence_id, expectedMigrationId: migrationId }); }
  catch (e) { if (e?.code) throw e; fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DECODE_FAILED', 'payload decode 失败'); }
  if (decoded.digest !== row.payload_sha256) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_DIGEST_MISMATCH', 'payload digest 不匹配');
  assertRowColumns(decoded.record, row, decoded.digest);
  return deepFreeze({ status: 'first_launch_config_evidence_read', record: decoded.record, payloadSha256: decoded.digest, observedOnly: true, noWrites: true, privateObservation: true, placeholder: true, callerFactsUnverified: true, authorization: false, startAuthorized: false, publicationAuthorized: false });
}

export const FIRST_LAUNCH_CONFIG_EVIDENCE_STORE_LIMITS = Object.freeze({ maxPayloadBytes: 8192, lockPurposes: ['core-write', 'migration'] });
