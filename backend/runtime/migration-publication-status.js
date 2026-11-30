// Read-only, sanitized publication status projection (Round24). DB-only: it does
// NOT hash core files, touch FS paths, call reconcile/apply/executor, or expose
// paths/tokens. Route must enforce read ACL + instance access before calling.
import { readGenerationCleanStop } from './generation-clean-stop.js';
import { ERRORS } from '../core/errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TRIAL_AGE_MS = 10 * 60_000;
const SOURCE_TO_CORE = { mojang: 'vanilla', paper: 'paper', folia: 'folia', purpur: 'purpur', fabric: 'fabric', forge: 'forge', neoforge: 'neoforge' };
const PHASE_ENUM = new Set(['candidate_ready','trial_attested','switch_intent','backup_ready','promoted','receipt_committed','rolled_back','failed','recovery_required']);
const STATE_ENUM = new Set(['prepared','switched','rolled_back','failed']);
function check(code, ok, reasonCode = null) { return { code, ok, reasonCode: ok ? null : reasonCode }; }

export function buildMigrationPublicationStatus({ db, receipts, instanceId, migrationId, now = Date.now() }) {
  if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
  const migration = db.prepare(`SELECT id,instance_id,state,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,trial_pid,trial_state
    FROM instance_migration WHERE id=?`).get(migrationId);
  if (!migration || migration.instance_id !== instanceId) throw ERRORS.NOT_FOUND('迁移不存在');
  // No root_dir, no full backup_manifest_json: only bounded scalar JSON extracts.
  const txn = db.prepare(`SELECT phase,provider,target_core,target_version,artifact_sha256,artifact_size,candidate_jar_sha256,
    old_receipt_id,new_receipt_id,commit_nonce,trial_attestation_id,java_runtime_id,java_snapshot_json,operation_id,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.kind') END AS manifest_kind,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.sourceDigest') END AS manifest_source_digest,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.backupId') END AS manifest_backup_id,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.migrationId') END AS manifest_migration_id,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.oldJarSha256') END AS manifest_old_sha,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.oldJarSize') END AS manifest_old_size,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.candidateSha256') END AS manifest_candidate_sha,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.candidateSize') END AS manifest_candidate_size,
    CASE WHEN json_valid(backup_manifest_json) THEN json_extract(backup_manifest_json,'$.manifestSha256') END AS manifest_digest
    FROM instance_migration_txn WHERE migration_id=?`).get(migrationId);
  const safePhase = PHASE_ENUM.has(txn?.phase) ? txn.phase : 'unknown';
  const safeMigrationState = STATE_ENUM.has(migration.state) ? migration.state : 'unknown';
  const instance = db.prepare('SELECT state,mc_version,core,deleted_at_ms FROM instance WHERE id=?').get(instanceId);
  const active = receipts?.getActive?.(instanceId) ?? null;
  const att = txn?.trial_attestation_id
    ? db.prepare('SELECT id,migration_id,artifact_sha256,candidate_jar_sha256,runtime_id,runtime_snapshot_json,ready_kind,evidence_sha256,attested_at_ms FROM instance_migration_trial_attestation WHERE id=?').get(txn.trial_attestation_id)
    : null;
  const processRows = db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(instanceId).c;
  const otherActive = db.prepare(`SELECT id FROM instance_migration WHERE instance_id=? AND id<>? AND state IN ('prepared','switched') LIMIT 1`).get(instanceId, migrationId);

  const manifestValid = Boolean(txn && txn.manifest_backup_id === migrationId && txn.manifest_migration_id === migrationId
    && txn.manifest_old_sha && Number.isInteger(txn.manifest_old_size) && txn.manifest_old_size > 0
    && txn.manifest_candidate_sha === txn.candidate_jar_sha256 && txn.manifest_candidate_size === txn.artifact_size
    && /^[0-9a-f]{64}$/.test(String(txn.manifest_digest ?? '')));
  const oldReceiptIntegrity = Boolean(active && txn && active.id === txn.old_receipt_id
    && /^[0-9a-f]{64}$/.test(String(active.artifactSha256 ?? '')) && Number.isInteger(active.artifactSize) && active.artifactSize > 0
    && active.artifactSha256 === txn.manifest_old_sha && active.artifactSize === txn.manifest_old_size);
  let snapshotEqual = false;
  try {
    snapshotEqual = Boolean(txn?.java_snapshot_json && att?.runtime_snapshot_json
      && txn.java_snapshot_json === att.runtime_snapshot_json);
  } catch { snapshotEqual = false; }
  const trialBound = Boolean(att && txn
    && att.migration_id === migrationId
    && att.artifact_sha256 === txn.artifact_sha256 && att.candidate_jar_sha256 === txn.candidate_jar_sha256
    && att.runtime_id === txn.java_runtime_id && txn.java_runtime_id && txn.java_snapshot_json
    && /^[0-9a-f]{64}$/.test(String(att.evidence_sha256 ?? '')) && snapshotEqual);
  const trialReady = Boolean(att && att.ready_kind === 'mc-ready');
  const fresh = Boolean(att && Number.isInteger(att.attested_at_ms) && att.attested_at_ms <= now && now - att.attested_at_ms <= MAX_TRIAL_AGE_MS);
  const committedFacts = Boolean(active && txn
    && safePhase === 'receipt_committed' && safeMigrationState === 'switched'
    && txn.new_receipt_id && active.id === txn.new_receipt_id
    && active.migrationId === migrationId
    && active.provider === txn.provider
    && active.instanceCore === migration.to_core
    && active.gameVersion === migration.to_mc_version
    && active.artifactSha256 === txn.candidate_jar_sha256
    && active.artifactSize === txn.artifact_size
    && instance && instance.state === 'stopped' && instance.deleted_at_ms == null
    && instance.core === migration.to_core && instance.mc_version === migration.to_mc_version
    && txn.java_runtime_id && txn.java_snapshot_json);
  const rolledBackFacts = Boolean(active && txn
    && txn.phase === 'rolled_back' && safeMigrationState === 'rolled_back'
    && active.id === txn.old_receipt_id
    && active.artifactSha256 === txn.manifest_old_sha && active.artifactSize === txn.manifest_old_size
    && active.gameVersion === migration.from_mc_version && active.instanceCore === migration.from_core
    && instance && instance.state === 'stopped' && instance.deleted_at_ms == null
    && instance.core === migration.from_core && instance.mc_version === migration.from_mc_version);

  const checks = [];
  checks.push(check('JOURNAL_PRESENT', Boolean(txn), txn ? null : 'JOURNAL_MISSING'));
  checks.push(check('BACKUP_MANIFEST_VALID', manifestValid, manifestValid ? null : 'BACKUP_MANIFEST_INVALID'));
  checks.push(check('OLD_RECEIPT_ARTIFACT_VALID', oldReceiptIntegrity, oldReceiptIntegrity ? null : 'OLD_RECEIPT_INVALID'));
  checks.push(check('TRIAL_BOUND', trialBound, trialBound ? null : 'TRIAL_BINDING_MISSING'));
  checks.push(check('TRIAL_READY', trialReady, trialReady ? null : 'TRIAL_NOT_READY'));
  checks.push(check('TRIAL_FRESH', fresh, fresh ? null : 'TRIAL_EVIDENCE_STALE'));
  checks.push(check('MIGRATION_PREPARED', safeMigrationState === 'prepared', safeMigrationState === 'prepared' ? null : 'MIGRATION_STATE_NOT_PREPARED'));
  checks.push(check('INSTANCE_STOPPED', Boolean(instance && instance.deleted_at_ms == null && instance.state === 'stopped'), instance && instance.deleted_at_ms == null && instance.state === 'stopped' ? null : 'INSTANCE_NOT_STOPPED'));
  checks.push(check('INSTANCE_FROM_MATCH', Boolean(instance && instance.core === migration.from_core && instance.mc_version === migration.from_mc_version), 'INSTANCE_VERSION_MISMATCH'));
  checks.push(check('NO_PROCESS_ROW', processRows === 0, processRows === 0 ? null : 'INSTANCE_PROCESS_PRESENT'));
  checks.push(check('NO_OTHER_ACTIVE_MIGRATION', !otherActive, otherActive ? 'OTHER_ACTIVE_MIGRATION' : null));
  checks.push(check('ACTIVE_OLD_RECEIPT', Boolean(active && txn && active.id === txn.old_receipt_id), active && txn && active.id === txn.old_receipt_id ? null : 'OLD_RECEIPT_MISSING_OR_MISMATCH'));
  checks.push(check('COMMITTED_METADATA', committedFacts, committedFacts ? null : 'COMMITTED_METADATA_INCOMPLETE'));
  checks.push(check('ROLLED_BACK_METADATA', rolledBackFacts, rolledBackFacts ? null : 'ROLLED_BACK_METADATA_INCOMPLETE'));

  let status;
  let reasonCode = null;
  if (!txn) { status = 'recovery_required'; reasonCode = 'JOURNAL_MISSING'; }
  else if (safeMigrationState === 'failed' || safePhase === 'failed') { status = 'recovery_required'; reasonCode = 'PUBLICATION_FAILED'; }
  else if (safeMigrationState === 'rolled_back') {
    if (safePhase !== 'rolled_back' || !rolledBackFacts) { status = 'recovery_required'; reasonCode = 'ROLLED_BACK_CONFLICT'; }
    else { status = 'rolled_back'; }
  } else if (safePhase === 'receipt_committed' && safeMigrationState === 'switched') {
    if (!committedFacts) { status = 'recovery_required'; reasonCode = 'COMMITTED_METADATA_INCOMPLETE'; }
    else { status = 'committed_metadata_only'; }
  } else if (safePhase === 'backup_ready') {
    const integrity = checks.filter((c) => !['TRIAL_READY', 'TRIAL_FRESH', 'COMMITTED_METADATA', 'ROLLED_BACK_METADATA'].includes(c.code));
    if (!integrity.every((c) => c.ok)) {
      status = 'recovery_required';
      reasonCode = integrity.find((c) => !c.ok)?.reasonCode ?? 'INTEGRITY_CHECK_FAILED';
    } else if (!trialReady) { status = 'not_ready'; reasonCode = 'TRIAL_NOT_READY'; }
    else if (!fresh) { status = 'stale'; reasonCode = 'TRIAL_EVIDENCE_STALE'; }
    else { status = 'db_checks_passed'; }
  } else if (['candidate_ready', 'trial_attested', 'switch_intent', 'promoted'].includes(safePhase)) {
    status = safePhase === 'promoted' ? 'recovery_required' : 'not_ready';
    reasonCode = safePhase === 'promoted' ? 'CRASH_RECONCILIATION_REQUIRED' : 'PUBLICATION_NOT_PREPARED';
  } else {
    status = 'unknown'; reasonCode = 'UNKNOWN_PUBLICATION_STATE';
  }

  let managed;
  if (txn?.manifest_kind === 'managed-candidate-v1') {
    const op = db.prepare("SELECT state FROM operation WHERE id=? AND instance_id=? AND kind='migration.publish'").get(txn.operation_id, instanceId);
    const configRecorded = Boolean(db.prepare('SELECT 1 FROM instance_migration_first_launch_config_evidence WHERE migration_id=?').get(migrationId));
    const abandoned = Boolean(db.prepare('SELECT 1 FROM instance_managed_candidate_abandon WHERE migration_id=? AND instance_id=?').get(migrationId, instanceId));
    let action = 'preserve-for-recovery';
    if (op?.state === 'running' || op?.state === 'queued') action = 'wait-for-operation';
    else if (abandoned || (configRecorded && safePhase === 'receipt_committed')) action = 'check-startup-eligibility';
    else if (['failed','cancelled'].includes(op?.state) && safePhase === 'candidate_ready' && safeMigrationState === 'prepared'
      && txn.java_runtime_id === null && txn.java_snapshot_json === null && txn.trial_attestation_id === null
      && txn.commit_nonce === null && migration.trial_pid === null && migration.trial_state === 'pending'
      && /^[a-f0-9]{64}$/.test(txn.manifest_source_digest ?? '') && active?.id === txn.old_receipt_id
      && instance?.state === 'stopped' && instance.deleted_at_ms == null && processRows === 0 && !otherActive
      && !db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=? AND owner_pid IS NOT NULL').get(instanceId)) {
      action = 'try-rollback-unstarted-candidate';
    }
    const postpublish = db.prepare(`SELECT state FROM instance_generation_postpublish_rollback
      WHERE migration_id=? AND instance_id=?`).get(migrationId, instanceId);
    let postpublishRollback = { state: 'unavailable' };
    if (postpublish?.state === 'moving') {
      postpublishRollback = { state: 'recovery_required' };
      action = 'preserve-for-recovery';
      status = 'recovery_required';
      reasonCode = 'POSTPUBLISH_ROLLBACK_PENDING';
    } else if (postpublish?.state === 'complete') {
      postpublishRollback = { state: 'complete' };
      action = 'check-startup-eligibility';
      status = 'rolled_back';
      reasonCode = null;
    } else if (configRecorded && committedFacts && processRows === 0 && !otherActive &&
        migration.trial_pid === null && migration.trial_state === 'passed' &&
        (readGenerationCleanStop(db, instanceId, migrationId) ||
          (!db.prepare('SELECT 1 FROM instance_start_attempt WHERE migration_id=?').get(migrationId) &&
           !db.prepare('SELECT 1 FROM instance_generation_launch WHERE instance_id=?').get(instanceId))) &&
        !db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=? AND owner_pid IS NOT NULL').get(instanceId)) {
      postpublishRollback = { state: 'candidate', expectedReceiptId: txn.new_receipt_id };
    }
    managed = { operationId: UUID_RE.test(txn.operation_id ?? '') ? txn.operation_id : null,
      operationState: op?.state ?? null, action, postpublishRollback };
  }

  return {
    schemaVersion: 1,
    instanceId,
    migrationId,
    status,
    reasonCode,
    phase: safePhase,
    migrationState: safeMigrationState,
    ...(managed ? { managed } : {}),
    checks,
    notGuarantee: true,
    metadataOnly: true,
    summary: {
      readOnly: true,
      coreHashed: false,
      pathsExposed: false,
      diagnosticOnly: true,
      publishPermission: false,
      notGuarantee: true,
      localCoreProof: false,
      activeReceiptMatched: Boolean(active && txn && active.id === txn.old_receipt_id),
      trialReady,
      trialFresh: fresh,
      actionRequired: status === 'recovery_required' ? 'manual_recovery' : null,
    },
  };
}
