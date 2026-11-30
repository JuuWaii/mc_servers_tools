import fs from 'node:fs';
import path from 'node:path';
import { ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { fingerprintManagedSource } from './managed-generation-candidate.js';
import { collectGenerationTreeBaseline, recheckGenerationTreeBaseline } from './generation-tree-baseline.js';

const SHA = /^[a-f0-9]{64}$/;
const RECOVERY_MESSAGE = '无法确认候选停在试运行前。请保留实例、候选及迁移日志，通过发布状态确认阶段，暂勿重新发布、启动或手工移动目录。';

function readFacts(db, instanceId, migrationId) {
  return db.prepare(`SELECT m.state, m.candidate_dir, m.trial_pid, m.trial_state,
      t.phase, t.commit_nonce, t.java_runtime_id, t.java_snapshot_json, t.trial_attestation_id, t.backup_manifest_json, t.old_receipt_id,
      o.state AS operation_state, i.state AS instance_state, i.deleted_at_ms, i.root_dir,
      r.artifact_sha256, r.artifact_size,
      EXISTS(SELECT 1 FROM instance_lock WHERE instance_id=i.id AND owner_pid IS NOT NULL) AS process_lock,
      EXISTS(SELECT 1 FROM instance_process WHERE instance_id=i.id) AS process_row
    FROM instance_migration m JOIN instance i ON i.id=m.instance_id
    JOIN instance_migration_txn t ON t.migration_id=m.id
    LEFT JOIN operation o ON o.id=t.operation_id AND o.instance_id=i.id AND o.kind='migration.publish'
    LEFT JOIN instance_core_receipt r ON r.id=t.old_receipt_id AND r.instance_id=i.id AND r.status='active'
      AND r.game_version=i.mc_version AND r.instance_core=i.core AND r.artifact_path_relative='server/server.jar'
    WHERE m.id=? AND m.instance_id=?`).get(migrationId, instanceId);
}

function isManaged(row) {
  try { return JSON.parse(row?.backup_manifest_json)?.kind === 'managed-candidate-v1'; }
  catch { return false; }
}

export function isManagedCandidate(db, instanceId, migrationId) {
  return isManaged(readFacts(db, instanceId, migrationId));
}

function chooseSafeSource(db, dataDir, instanceId, migrationId) {
  const row = readFacts(db, instanceId, migrationId);
  const hold = () => ERRORS.CONFLICT(RECOVERY_MESSAGE, { code: 'MANAGED_GENERATION_RECOVERY_REQUIRED' });
  if (!isManaged(row) || row.state !== 'prepared' || row.phase !== 'candidate_ready'
      || row.java_runtime_id !== null || row.java_snapshot_json !== null || row.trial_attestation_id !== null
      || row.commit_nonce !== null || row.trial_pid !== null || ![null, 'pending'].includes(row.trial_state)
      || !['failed', 'cancelled'].includes(row.operation_state) || row.instance_state !== 'stopped' || row.deleted_at_ms !== null
      || row.process_row || row.process_lock || !SHA.test(row.artifact_sha256 ?? '') ||
      row.root_dir !== path.join(dataDir, 'instances', instanceId)) throw hold();
  const manifest = JSON.parse(row.backup_manifest_json);
  if (!SHA.test(manifest.sourceDigest ?? '') || !isUuid(manifest.scratchId) ||
      row.candidate_dir !== path.join(dataDir, 'generation-staging', instanceId, manifest.scratchId)) throw hold();
  const journalRoot = path.join(dataDir, 'generation-journal');
  const journalStat = fs.lstatSync(journalRoot, { throwIfNoEntry: false });
  if (journalStat && (!journalStat.isDirectory() || fs.realpathSync(journalRoot) !== journalRoot ||
      fs.lstatSync(path.join(journalRoot, instanceId), { throwIfNoEntry: false }))) throw hold();
  return { row, manifest };
}

export async function abandonUnstartedManagedCandidate({ db, dataDir, instanceId, migrationId, locks, lockToken }) {
  const assertLease = () => locks.assertOwned(instanceId, lockToken, { purpose: 'core-write' });
  assertLease();
  const source = chooseSafeSource(db, dataDir, instanceId, migrationId);
  const baseline = await collectGenerationTreeBaseline({ root: source.row.root_dir });
  const sourceDigest = fingerprintManagedSource(baseline);
  const oldJar = baseline.entries.find(entry => entry.rel === 'server/server.jar');
  if (sourceDigest !== source.manifest.sourceDigest ||
      oldJar?.sha256 !== source.row.artifact_sha256 || oldJar.size !== source.row.artifact_size) {
    throw ERRORS.CONFLICT(RECOVERY_MESSAGE, { code: 'MANAGED_GENERATION_SOURCE_CHANGED' });
  }
  await recheckGenerationTreeBaseline({ root: source.row.root_dir, baseline });
  db.exec('BEGIN IMMEDIATE');
  try {
    assertLease();
    const current = chooseSafeSource(db, dataDir, instanceId, migrationId);
    if (JSON.stringify(current) !== JSON.stringify(source)) throw ERRORS.CONFLICT(RECOVERY_MESSAGE);
    const now = Date.now();
    db.prepare(`INSERT INTO instance_managed_candidate_abandon
      (migration_id,instance_id,old_receipt_id,source_tree_sha256,reverted_at_ms) VALUES (?,?,?,?,?)`)
      .run(migrationId, instanceId, source.row.old_receipt_id, sourceDigest, now);
    db.prepare("UPDATE instance_migration SET state='rolled_back',updated_at_ms=? WHERE id=?").run(now, migrationId);
    db.prepare("UPDATE instance_migration_txn SET phase='rolled_back',updated_at_ms=? WHERE migration_id=?").run(now, migrationId);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
