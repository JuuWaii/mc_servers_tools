// Detached, read-only migration publication planner (Round21). It composes the
// task64 read-only backup verifier with an unclosed-state scan and returns a
// validated in-memory plan. It never writes DB/files, never applies/switches,
// never launches anything, and is not connected to any route.
import { ERRORS } from '../core/errors.js';
import { MigrationBackupVerifier } from './migration-backup-verifier.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTIVE_OP_STATES = ['queued', 'running'];
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export class PublicationPlan {
  #data;
  constructor(data) { this.#data = deepFreeze(structuredClone(data)); }
  get status() { return this.#data.status; }
  get migrationId() { return this.#data.migrationId; }
  get instanceId() { return this.#data.instanceId; }
  get from() { return this.#data.from; }
  get to() { return this.#data.to; }
  get digests() { return this.#data.digests; }
  get steps() { return this.#data.steps; }
  toJSON() { return { status: this.status, migrationId: this.migrationId, instanceId: this.instanceId, from: this.from, to: this.to, digests: this.digests, steps: this.steps }; }
}

export class MigrationPublicationPlanner {
  #trustedPlans;
  constructor({ db, instances, receipts, locks, dataDir, verifier = null, now = Date.now,
    maxBytes = 256 * 1024 * 1024 } = {}) {
    if (!db || !instances || !receipts || !locks || !dataDir) throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.receipts = receipts;
    this.locks = locks;
    this.dataDir = dataDir;
    this.now = now;
    this.verifier = verifier ?? new MigrationBackupVerifier({ db, instances, receipts, locks, dataDir, maxBytes });
    this.#trustedPlans = new WeakSet();
  }

  #checkUnclosed(instanceId, migrationId, migration) {
    if (migration.state !== 'prepared') throw conflict('MIGRATION_STATE_UNCLOSED', `migration state=${migration.state}`);
    const txn = this.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txn || txn.phase !== 'backup_ready') {
      throw conflict('MIGRATION_STATE_UNCLOSED', `journal phase=${txn?.phase ?? 'missing'}`);
    }
    const other = this.db.prepare(`SELECT id FROM instance_migration
      WHERE instance_id=? AND id<>? AND state IN ('prepared','switched') ORDER BY created_at_ms DESC LIMIT 1`).get(instanceId, migrationId);
    if (other) throw conflict('MIGRATION_STATE_UNCLOSED', 'another active migration exists');
    const ops = this.db.prepare(`SELECT id FROM operation
      WHERE instance_id=? AND state IN (${ACTIVE_OP_STATES.map(() => '?').join(',')}) LIMIT 1`).all(instanceId, ...ACTIVE_OP_STATES);
    if (ops.length > 0) throw conflict('OPERATION_STATE_UNCLOSED', 'active operation state exists');
    if (this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(instanceId).c > 0) {
      throw conflict('INSTANCE_PROCESS_PRESENT', 'instance has process row');
    }
  }

  async plan({ migrationId, lockToken }) {
    if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
    if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
    const migrationBefore = { ...migration };
    const txnBefore = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txnBefore) throw conflict('MIGRATION_STATE_UNCLOSED', 'journal missing');
    const instanceBefore = this.db.prepare('SELECT id,state,mc_version,core,core_version,root_dir,deleted_at_ms FROM instance WHERE id=?').get(migration.instance_id);
    const attestationBefore = txnBefore.trial_attestation_id
      ? this.db.prepare('SELECT * FROM instance_migration_trial_attestation WHERE id=?').get(txnBefore.trial_attestation_id)
      : null;
    this.#checkUnclosed(migration.instance_id, migrationId, migration);

    // Task64 verifier performs the exact canonical old/live + new bundle checks
    // under the live lock; this planner adds the DB/migration state scan only.
    const verified = await this.verifier.verify({ migrationId, lockToken });
    this.verifier.assertFresh(verified, { migrationId, lockToken });
    // Recheck lock + FULL identity/journal snapshot after await. Never build a
    // plan from newer JSON: compare to pre-await snapshots and use those.
    const lockNow = this.db.prepare('SELECT instance_id,purpose,owner_token FROM instance_operation_lock WHERE instance_id=?').get(migration.instance_id);
    if (!lockNow || lockNow.owner_token !== lockToken || !['core-write', 'migration'].includes(lockNow.purpose)) {
      throw conflict('MIGRATION_LOCK_PROOF_MISSING', 'verifier 后实例锁 proof 不匹配');
    }
    this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lockNow.purpose });
    const migrationNow = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
    const identityFields = ['id', 'instance_id', 'from_mc_version', 'from_core', 'from_core_version', 'to_mc_version', 'to_core', 'to_core_version', 'state'];
    if (!migrationNow || identityFields.some((key) => migrationNow[key] !== migrationBefore[key])) {
      throw conflict('MIGRATION_IDENTITY_CHANGED', 'verifier 后 migration identity/from/to 变化');
    }
    const txnAfter = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    const txnFields = ['phase', 'provider', 'target_core', 'target_version', 'artifact_sha256', 'artifact_size',
      'artifact_source_url', 'candidate_jar_sha256', 'trial_attestation_id', 'java_runtime_id', 'java_snapshot_json',
      'old_receipt_id', 'new_receipt_id', 'backup_dir', 'backup_manifest_json', 'operation_id', 'commit_nonce', 'failure_reason'];
    if (!txnAfter || txnFields.some((key) => JSON.stringify(txnAfter[key]) !== JSON.stringify(txnBefore[key]))) {
      throw conflict('MIGRATION_IDENTITY_CHANGED', 'verifier 后 journal full identity/manifest 变化');
    }
    const instanceAfter = this.db.prepare('SELECT id,state,mc_version,core,core_version,root_dir,deleted_at_ms FROM instance WHERE id=?').get(migration.instance_id);
    const instanceFields = ['id', 'state', 'mc_version', 'core', 'core_version', 'root_dir', 'deleted_at_ms'];
    if (!instanceBefore || !instanceAfter || instanceFields.some((key) => instanceAfter[key] !== instanceBefore[key])) {
      throw conflict('MIGRATION_IDENTITY_CHANGED', 'verifier 后 instance state/core/version/root 变化');
    }
    const attestationAfter = txnBefore.trial_attestation_id
      ? this.db.prepare('SELECT * FROM instance_migration_trial_attestation WHERE id=?').get(txnBefore.trial_attestation_id)
      : null;
    const attFields = ['id', 'migration_id', 'artifact_sha256', 'candidate_jar_sha256', 'runtime_id', 'runtime_snapshot_json', 'ready_kind', 'evidence_sha256', 'attested_at_ms'];
    if (JSON.stringify(attestationAfter ?? null) !== JSON.stringify(attestationBefore ?? null)
      || (attestationBefore && attFields.some((key) => attestationAfter?.[key] !== attestationBefore[key]))) {
      throw conflict('MIGRATION_IDENTITY_CHANGED', 'verifier 后 attestation 变化');
    }
    this.#checkUnclosed(migration.instance_id, migrationId, migrationNow);
    const txn = txnBefore;
    let manifest;
    try { manifest = JSON.parse(txnBefore.backup_manifest_json); } catch { throw conflict('BACKUP_DB_INTENT_INVALID', 'manifest 不可解析'); }
    if (!manifest || manifest.backupId !== migrationId || manifest.migrationId !== migrationId
      || manifest.candidateSha256 !== txn.candidate_jar_sha256 || manifest.oldReceiptId !== txn.old_receipt_id) {
      throw conflict('BACKUP_DB_INTENT_INVALID', 'DB manifest 与 journal 不一致');
    }
    const oldReceipt = this.receipts.getActive(migration.instance_id);
    if (!oldReceipt || oldReceipt.id !== txn.old_receipt_id
      || oldReceipt.artifactSha256 !== manifest.oldJarSha256 || oldReceipt.artifactSize !== manifest.oldJarSize) {
      throw conflict('LIVE_RECEIPT_MISMATCH', '旧 receipt 与 plan 不一致');
    }
    const plan = new PublicationPlan({
      status: 'planned', migrationId, instanceId: migration.instance_id,
      from: {
        core: migration.from_core, version: migration.from_mc_version,
        receiptId: oldReceipt.id, artifactSha256: manifest.oldJarSha256, artifactSize: manifest.oldJarSize,
      },
      to: {
        core: migration.to_core, version: migration.to_mc_version,
        candidateSha256: manifest.candidateSha256, candidateSize: manifest.candidateSize,
      },
      digests: {
        backupManifestSha256: manifest.manifestSha256,
        candidateSha256: manifest.candidateSha256,
        backupVerification: verified.digest,
      },
      steps: [
        { kind: 'stage_verified_bundle', existing: true, subject: 'backup+candidate' },
        { kind: 'switch_intent', requires: 'operation_commit', applies: false },
        { kind: 'promote_candidate', applies: false, subject: 'server/server.jar' },
        { kind: 'commit_receipt_and_instance', applies: false, atomic: false },
        { kind: 'rollback_from_backup', applies: false, subject: 'backup/server/server.jar' },
      ],
    });
    this.#trustedPlans.add(plan);
    return plan;
  }

  isTrusted(plan) { return plan instanceof PublicationPlan && this.#trustedPlans.has(plan); }
}
