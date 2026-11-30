// Independent trusted internal trial-attestation helper (task58, hardened).
// It NEVER starts a game and NEVER accepts caller readiness fields. Evidence is
// resolved by an injected internal observer by evidenceId; without a real
// observer every attempt fails closed. All migration/journal reads and lock proof
// happen INSIDE BEGIN IMMEDIATE after the async observer await (no TOCTOU).
// It only writes one-use attestation + txn trial_attested; no switch/receipt.
import { ERRORS } from '../core/errors.js';

const SHA_RE = /^[0-9a-f]{64}$/;
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

export class MigrationTrialAttestation {
  constructor({ db, locks = null, resolveTrialEvidence = null, now = Date.now, maxEvidenceAgeMs = 10 * 60_000 } = {}) {
    if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.locks = locks;
    this.resolveTrialEvidence = resolveTrialEvidence;
    this.now = now;
    this.maxEvidenceAgeMs = maxEvidenceAgeMs;
  }

  /** Only IDs/token; readiness/process/port fields must come from observer. */
  async record({ migrationId, evidenceId, lockToken }) {
    if (typeof migrationId !== 'string' || !migrationId) throw ERRORS.BAD_REQUEST('migrationId 必填');
    if (typeof evidenceId !== 'string' || !evidenceId) throw ERRORS.BAD_REQUEST('evidenceId 必填');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    if (!this.resolveTrialEvidence) throw conflict('TRIAL_OBSERVER_UNAVAILABLE', '未接入真实 trial observer');
    if (!this.locks || typeof this.locks.assertOwned !== 'function') {
      throw conflict('TRIAL_LIVE_LOCK_REQUIRED', '需要活的 instance lock provider');
    }
    const evidence = await this.resolveTrialEvidence(evidenceId);
    if (!evidence) throw conflict('TRIAL_EVIDENCE_NOT_FOUND', 'observer 无此 evidence');
    this.#validateShape(evidence, evidenceId);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // All journal state and lock proof are re-read inside the write txn.
      const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
      if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
      if (migration.instance_id !== evidence.instanceId) throw conflict('TRIAL_FOREIGN_INSTANCE', 'evidence 与 migration 实例不一致');
      const lock = this.db.prepare('SELECT instance_id,purpose,owner_token,operation_id FROM instance_operation_lock WHERE instance_id=?').get(migration.instance_id);
      if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) {
        throw conflict('TRIAL_LOCK_PROOF_MISSING', '实例锁 proof 不匹配');
      }
      this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });
      const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
      if (!txn) throw conflict('MIGRATION_TXN_MISSING', '缺少 0018 journal');
      if (lock.operation_id!==txn.operation_id) throw conflict('TRIAL_OPERATION_MISMATCH','当前租约操作与试运行事务不一致');
      if (migration.state !== 'prepared' || txn.phase !== 'candidate_ready') {
        throw conflict('MIGRATION_NOT_CANDIDATE_READY', `migration=${migration.state}, txn=${txn.phase}`);
      }
      if (txn.trial_attestation_id) throw conflict('TRIAL_ALREADY_ATTESTED', '该 journal 已有 attestation');
      if (this.db.prepare('SELECT id FROM instance_migration_trial_attestation WHERE id=?').get(evidence.evidenceId)) {
        throw conflict('TRIAL_ALREADY_ATTESTED', 'evidence 已使用');
      }
      if (evidence.migrationId !== migrationId) throw conflict('TRIAL_FOREIGN_MIGRATION', 'evidence 属于其他迁移');
      if (!txn.operation_id || evidence.operationId !== txn.operation_id) {
        throw conflict('TRIAL_OPERATION_MISMATCH', 'evidence operation 与 journal 不一致/缺失');
      }
      const artifactSha = txn.candidate_jar_sha256;
      if (!SHA_RE.test(String(artifactSha ?? '')) || txn.artifact_sha256 !== artifactSha) {
        throw conflict('TRIAL_SINGLE_ARTIFACT_REQUIRED', 'journal 不是单 JAR 同 sha');
      }
      if (evidence.candidate.sha256 !== artifactSha || evidence.candidate.fileSha256 !== artifactSha) {
        throw conflict('TRIAL_CANDIDATE_HASH_MISMATCH', 'evidence 候选/文件 hash 不匹配');
      }
      if (evidence.candidate.size !== txn.artifact_size || txn.artifact_size <= 0) {
        throw conflict('TRIAL_CANDIDATE_SIZE_MISMATCH', 'evidence 候选 size 不匹配');
      }
      if (evidence.candidate.cwdId !== migrationId || !evidence.process.cwdOwned || evidence.process.cwdId !== migrationId) {
        throw conflict('TRIAL_CWD_NOT_OWNED', 'candidate/process cwd 不属于该 scratch');
      }
      if (!txn.java_runtime_id || evidence.runtime.runtimeId !== txn.java_runtime_id) {
        throw conflict('TRIAL_RUNTIME_NOT_CONFIGURED', 'journal 未绑定 runtime 或 evidence 不一致');
      }
      if (!txn.java_snapshot_json) throw conflict('TRIAL_RUNTIME_NOT_CONFIGURED', 'journal 缺少 runtime snapshot');
      let txnSnapshot;
      try { txnSnapshot = JSON.parse(txn.java_snapshot_json); } catch { throw conflict('TRIAL_RUNTIME_NOT_CONFIGURED', 'journal runtime snapshot 不可解析'); }
      if (!evidence.runtime.snapshot || JSON.stringify(txnSnapshot) !== JSON.stringify(evidence.runtime.snapshot)) {
        throw conflict('TRIAL_RUNTIME_SNAPSHOT_MISMATCH', 'evidence runtime snapshot 与 journal 不一致');
      }
      const now = this.now();
      if (!(evidence.process.startedAtMs <= evidence.readiness.observedAtMs)) throw conflict('TRIAL_TIME_INVALID', 'process 启动晚于 readiness');
      if (!(evidence.readiness.observedAtMs <= now) || now - evidence.readiness.observedAtMs > this.maxEvidenceAgeMs) {
        throw conflict('TRIAL_EVIDENCE_STALE', 'readiness evidence 过期/未来');
      }
      if (evidence.readiness.kind !== 'mc-ready' || evidence.readiness.source !== 'server-stdout' || evidence.readiness.levelReady !== true) {
        throw conflict('TRIAL_READINESS_NOT_ACTUAL', '必须是真实 server-stdout mc-ready level readiness');
      }
      if (evidence.port.loopback !== true || !Number.isInteger(evidence.port.port)
        || evidence.port.port < 40000 || evidence.port.port > 40099 || !evidence.port.id) {
        throw conflict('TRIAL_PORT_INVALID', '必须是独立 40000-40099 loopback 端口');
      }

      const ins = this.db.prepare(`INSERT INTO instance_migration_trial_attestation
        (id, migration_id, artifact_sha256, candidate_jar_sha256, runtime_id, runtime_snapshot_json,
         port, loopback, ready_kind, evidence_sha256, attested_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        evidence.evidenceId, migrationId, artifactSha, artifactSha, evidence.runtime.runtimeId,
        txn.java_snapshot_json, evidence.port.port, 1, evidence.readiness.kind,
        evidence.evidenceSha256, evidence.readiness.observedAtMs,
      );
      if (ins.changes !== 1) throw conflict('TRIAL_ATTESTATION_INSERT_FAILED', 'attestation 插入失败');
      const upd = this.db.prepare(`UPDATE instance_migration_txn
        SET phase='trial_attested', trial_attestation_id=?, updated_at_ms=?
        WHERE migration_id=? AND phase='candidate_ready' AND trial_attestation_id IS NULL`).run(
        evidence.evidenceId, now, migrationId,
      );
      if (upd.changes !== 1) throw conflict('TRIAL_CAS_FAILED', 'journal CAS 失败（可能已被使用）');
      this.db.exec('COMMIT');
      return { status: 'trial_attested', migrationId, attestationId: evidence.evidenceId, observedAtMs: evidence.readiness.observedAtMs, port: evidence.port.port };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  #validateShape(evidence, evidenceId) {
    const bad = (code, msg) => { throw conflict(code, msg); };
    if (!evidence || typeof evidence !== 'object') bad('TRIAL_EVIDENCE_INVALID', 'evidence 非法');
    if (evidence.evidenceId !== evidenceId) bad('TRIAL_EVIDENCE_ID_MISMATCH', 'evidence id 不一致');
    if (!SHA_RE.test(String(evidence.evidenceSha256 ?? ''))) bad('TRIAL_EVIDENCE_INVALID', 'evidence sha256 不合法');
    if (typeof evidence.migrationId !== 'string' || typeof evidence.instanceId !== 'string') bad('TRIAL_EVIDENCE_INVALID', 'migration/instance id 必填');
    if (typeof evidence.operationId !== 'string' || !evidence.operationId) bad('TRIAL_EVIDENCE_INVALID', 'operation id 必填');
    const c = evidence.candidate;
    if (!c || !SHA_RE.test(String(c.sha256 ?? '')) || !SHA_RE.test(String(c.fileSha256 ?? ''))
      || !Number.isInteger(c.size) || c.size <= 0 || typeof c.cwdId !== 'string' || !c.cwdId) bad('TRIAL_EVIDENCE_INVALID', 'candidate 字段不完整');
    const rt = evidence.runtime;
    if (!rt || typeof rt.runtimeId !== 'string' || !rt.runtimeId || typeof rt.version !== 'string' || !rt.version
      || !rt.snapshot || typeof rt.snapshot !== 'object') bad('TRIAL_EVIDENCE_INVALID', 'runtime 字段/snapshot 不完整');
    const pr = evidence.process;
    if (!pr || typeof pr.runId !== 'string' || !pr.runId || typeof pr.bootId !== 'string' || !pr.bootId
      || !Number.isInteger(pr.pid) || pr.pid <= 0 || !Number.isInteger(pr.startedAtMs)
      || typeof pr.cwdOwned !== 'boolean' || typeof pr.cwdId !== 'string' || !pr.cwdId) bad('TRIAL_EVIDENCE_INVALID', 'process 身份字段不完整');
    if (!evidence.port || typeof evidence.port.id !== 'string' || !evidence.port.id) bad('TRIAL_EVIDENCE_INVALID', 'port id 必填');
    if (!evidence.readiness || !Number.isInteger(evidence.readiness.observedAtMs)) bad('TRIAL_EVIDENCE_INVALID', 'readiness 时间缺失');
  }
}
