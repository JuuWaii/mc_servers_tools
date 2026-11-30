// Pure SQLite atomic commit layer for migration + core receipt (task50).
// NOT wired to HTTP/start/eligibility. The exported service is intentionally
// unusable for production until a producer supplies:
//   - an instance lock token held for purpose core-write/migration,
//   - a persisted 0018 journal at phase `promoted` whose trial attestation is
//     tied to the real candidate artifact,
//   - the old active receipt id and FS-pair verification performed by the
//     producer before calling commit().
// It never writes files, reads user dirs, or trusts request/seed trial payloads;
// all trust inputs are DB rows that a producer must have created legitimately.
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';

const OFFICIAL_HOSTS = {
  mojang: ['piston-data.mojang.com', 'piston-meta.mojang.com'],
  paper: ['fill-data.papermc.io', 'fill.papermc.io'],
  folia: ['fill-data.papermc.io', 'fill.papermc.io'],
  purpur: ['api.purpurmc.org', 'purpurmc.org', 'cdn.purpurmc.org'],
  fabric: ['meta.fabricmc.net', 'maven.fabricmc.net'],
  forge: ['files.minecraftforge.net', 'maven.minecraftforge.net'],
  neoforge: ['maven.neoforged.net'],
};
const SOURCE_TO_CORE = {
  mojang: 'vanilla', paper: 'paper', folia: 'folia', purpur: 'purpur',
  fabric: 'fabric', forge: 'forge', neoforge: 'neoforge',
};

function conflict(code, message, details = {}) {
  return ERRORS.CONFLICT(message, { code, ...details });
}

export class MigrationReceiptTransaction {
  constructor({ db, locks = null, now = Date.now, newReceiptId = null, faultAfter = null, maxAttestationAgeMs = 86_400_000 } = {}) {
    if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
      throw ERRORS.LOCK_UNAVAILABLE();
    }
    this.db = db;
    this.locks = locks;
    this.now = now;
    this.maxAttestationAgeMs = maxAttestationAgeMs;
    this.newReceiptId = newReceiptId;
    this.faultAfter = faultAfter; // test-only; production producer must not set this
  }

  #fault(step) {
    if (this.faultAfter === step) throw Object.assign(new Error(`injected fault after ${step}`), { code: 'TEST_FAULT' });
  }

  /**
   * Commit migration -> core receipt atomically. Caller supplies only IDs/token;
   * artifact/provenance/trial data is read from DB (0018 journal + attestation).
   * FS verification is NOT performed here and must be done by the producer.
   */
  commit({ instanceId, migrationId, lockToken }) {
    if (typeof instanceId !== 'string' || !instanceId) throw ERRORS.BAD_REQUEST('instanceId 必填');
    if (typeof migrationId !== 'string' || !migrationId) throw ERRORS.BAD_REQUEST('migrationId 必填');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    const now = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Lock proof: exact current token for this instance, migration/core-write purpose.
      const lock = this.db.prepare(`SELECT instance_id, purpose, owner_token FROM instance_operation_lock
        WHERE instance_id = ?`).get(instanceId);
      if (!lock || lock.owner_token !== lockToken) throw conflict('MIGRATION_LOCK_PROOF_MISSING', '实例锁 token 不匹配');
      if (!['core-write', 'migration'].includes(lock.purpose)) {
        throw conflict('MIGRATION_LOCK_PURPOSE_INVALID', '锁 purpose 不是 core-write/migration');
      }
      // DB row alone is not proof: require the live lock provider to confirm
      // owner/session/current token (the feature remains unwired).
      if (!this.locks || typeof this.locks.assertOwned !== 'function') {
        throw conflict('MIGRATION_LIVE_LOCK_PROVIDER_REQUIRED', '需要活的实例锁 provider 进行 assertOwned');
      }
      this.locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose });

      const migration = this.db.prepare(`SELECT * FROM instance_migration WHERE id = ?`).get(migrationId);
      if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
      if (migration.instance_id !== instanceId) throw conflict('MIGRATION_INSTANCE_MISMATCH', '迁移不属于该实例');
      if (migration.state !== 'prepared') throw conflict('MIGRATION_STATE_NOT_PREPARED', `迁移状态为 ${migration.state}`);

      const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id = ?').get(migrationId);
      if (!txn) throw conflict('MIGRATION_TXN_MISSING', '缺少 0018 journal');
      if (txn.phase !== 'promoted') throw conflict('MIGRATION_TXN_NOT_PROMOTED', `journal phase=${txn.phase}`);
      if (!txn.trial_attestation_id) throw conflict('MIGRATION_TRIAL_MISSING', '缺少 trial attestation id');
      const attestation = this.db.prepare('SELECT * FROM instance_migration_trial_attestation WHERE id = ?')
        .get(txn.trial_attestation_id);
      if (!attestation) throw conflict('MIGRATION_TRIAL_MISSING', 'attestation 行不存在');
      if (attestation.migration_id !== migrationId) throw conflict('MIGRATION_TRIAL_INSTANCE_MISMATCH', 'attestation 不属于该迁移');
      if (attestation.artifact_sha256 !== txn.artifact_sha256
        || attestation.candidate_jar_sha256 !== txn.candidate_jar_sha256) {
        throw conflict('MIGRATION_TRIAL_ARTIFACT_MISMATCH', 'attestation 与 journal artifact 不一致');
      }
      if (attestation.ready_kind !== 'mc-ready') {
        throw conflict('MIGRATION_TRIAL_NOT_MC_READY', 'production commit 仅接受 mc-ready trial');
      }
      if (!Number.isInteger(attestation.port) || attestation.port < 40000 || attestation.port > 40099
        || attestation.loopback !== 1) {
        throw conflict('MIGRATION_TRIAL_PORT_UNTRUSTED', 'trial port 必须 40000-40099 loopback');
      }
      if (!/^[0-9a-f]{64}$/.test(String(attestation.evidence_sha256 ?? ''))) {
        throw conflict('MIGRATION_TRIAL_EVIDENCE_MISSING', 'trial evidence sha256 缺失/不合法');
      }
      if (!Number.isInteger(attestation.attested_at_ms)
        || attestation.attested_at_ms > now
        || now - attestation.attested_at_ms > this.maxAttestationAgeMs) {
        throw conflict('MIGRATION_TRIAL_STALE', 'trial attestation 过期/时间不合法');
      }
      if (!txn.java_runtime_id || !attestation.runtime_id || txn.java_runtime_id !== attestation.runtime_id) {
        throw conflict('MIGRATION_TRIAL_JAVA_MISMATCH', 'journal/attestation Java runtime 不一致');
      }
      if (txn.java_snapshot_json && attestation.runtime_snapshot_json) {
        let a; let b;
        try { a = JSON.parse(txn.java_snapshot_json); b = JSON.parse(attestation.runtime_snapshot_json); } catch { a = null; b = null; }
        if (!a || !b || JSON.stringify(a) !== JSON.stringify(b)) {
          throw conflict('MIGRATION_TRIAL_JAVA_SNAPSHOT_MISMATCH', 'journal/attestation Java snapshot 不一致');
        }
      }
      const source = txn.provider;
      if (!OFFICIAL_HOSTS[source]) throw conflict('MIGRATION_PROVIDER_UNTRUSTED', 'provider 非官方来源');
      let url;
      try { url = new URL(txn.artifact_source_url); } catch { url = null; }
      if (!url || url.protocol !== 'https:'
        || url.username || url.password || url.hash || (url.port && url.port !== '443')
        || !OFFICIAL_HOSTS[source].includes(url.hostname)) {
        throw conflict('MIGRATION_PROVENANCE_UNTRUSTED', 'artifact source URL 必须官方 https（无凭据/fragment/非标准端口）');
      }
      if (!/^[0-9a-f]{64}$/.test(String(txn.artifact_sha256 ?? ''))) {
        throw conflict('MIGRATION_ARTIFACT_UNTRUSTED', 'artifact sha256 不合法');
      }
      if (!Number.isInteger(txn.artifact_size) || txn.artifact_size <= 0) {
        throw conflict('MIGRATION_ARTIFACT_UNTRUSTED', 'artifact size 不合法');
      }
      const instanceCore = SOURCE_TO_CORE[source];
      if (migration.to_core !== instanceCore) throw conflict('MIGRATION_PROVIDER_CORE_MISMATCH', 'provider 与目标 core 不匹配');
      // Single-JAR scope only: target fields exact, and candidate/artifact SHA
      // must be equal. Multi-artifact is unsupported (not "unproven").
      if (txn.target_core !== migration.to_core || txn.target_version !== migration.to_mc_version) {
        throw conflict('MIGRATION_TXN_TARGET_MISMATCH', 'journal target core/version 不等于 migration.to_*');
      }
      if (!/^[0-9a-f]{64}$/.test(String(txn.candidate_jar_sha256 ?? ''))
        || txn.candidate_jar_sha256 !== txn.artifact_sha256) {
        throw conflict('MIGRATION_SINGLE_ARTIFACT_REQUIRED', '仅支持单 JAR：candidate sha 必须等于 artifact sha');
      }

      const instance = this.db.prepare('SELECT id, state, core, mc_version, core_version, java_binding_id, deleted_at_ms FROM instance WHERE id = ?')
        .get(instanceId);
      if (!instance) throw conflict('INSTANCE_NOT_FOUND', '实例不存在');
      if (instance.deleted_at_ms !== null) throw conflict('INSTANCE_DELETED', '实例已软删除');
      if (instance.state !== 'stopped') throw conflict('INSTANCE_NOT_STOPPED', '实例必须 stopped');
      const procCount = this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(instanceId).c;
      if (procCount > 0) throw conflict('INSTANCE_PROCESS_PRESENT', '实例存在进程记录，拒绝迁移提交');
      if (instance.mc_version !== migration.from_mc_version || instance.core !== migration.from_core) {
        throw conflict('INSTANCE_VERSION_CHANGED', '实例版本已偏离迁移 from 版本');
      }

      if (typeof txn.old_receipt_id !== 'string' || !txn.old_receipt_id) {
        throw conflict('OLD_RECEIPT_ID_MISSING', 'journal 必须显式固定 old_receipt_id');
      }
      const oldReceipt = this.db.prepare(`SELECT * FROM instance_core_receipt
        WHERE instance_id = ? AND status = 'active'`).get(instanceId);
      if (!oldReceipt) throw conflict('OLD_RECEIPT_MISSING', '缺少 active 旧核心 receipt');
      if (oldReceipt.id !== txn.old_receipt_id) {
        throw conflict('OLD_RECEIPT_MISMATCH', '旧 receipt id 与 journal 不一致');
      }
      if (oldReceipt.instance_id !== instanceId
        || SOURCE_TO_CORE[oldReceipt.provider] !== migration.from_core
        || oldReceipt.game_version !== migration.from_mc_version
        || oldReceipt.artifact_path_relative !== 'server/server.jar'
        || !/^[0-9a-f]{64}$/.test(String(oldReceipt.artifact_sha256 ?? ''))
        || !Number.isInteger(oldReceipt.artifact_size) || oldReceipt.artifact_size <= 0) {
        throw conflict('OLD_RECEIPT_INVALID', '旧 receipt 与实例/core/version/artifact 不完整不一致');
      }
      const newReceiptId = txn.new_receipt_id ?? this.newReceiptId ?? uuidv7(now);
      if (this.db.prepare('SELECT id FROM instance_core_receipt WHERE id = ?').get(newReceiptId)) {
        throw conflict('RECEIPT_ID_CONFLICT', '新 receipt id 已存在');
      }

      // All statements conditioned; any 0 changes aborts and rolls back.
      const migrationUpdate = this.db.prepare(`UPDATE instance_migration SET state='switched', updated_at_ms=?
        WHERE id=? AND instance_id=? AND state='prepared'`).run(now, migrationId, instanceId);
      if (migrationUpdate.changes !== 1) throw conflict('MIGRATION_CAS_FAILED', '迁移状态 CAS 失败');
      this.#fault('migration_switched');

      const txnUpdate = this.db.prepare(`UPDATE instance_migration_txn SET phase='receipt_committed',
        new_receipt_id=?, updated_at_ms=? WHERE migration_id=? AND phase='promoted'`).run(newReceiptId, now, migrationId);
      if (txnUpdate.changes !== 1) throw conflict('MIGRATION_TXN_CAS_FAILED', 'journal CAS 失败');
      this.#fault('txn_receipt_committed');

      const supersede = this.db.prepare(`UPDATE instance_core_receipt SET status='superseded', superseded_at_ms=?
        WHERE id=? AND instance_id=? AND status='active'`).run(now, oldReceipt.id, instanceId);
      if (supersede.changes !== 1) throw conflict('OLD_RECEIPT_CAS_FAILED', '旧 receipt CAS 失败');
      this.#fault('old_receipt_superseded');

      const insert = this.db.prepare(`INSERT INTO instance_core_receipt
        (id, instance_id, receipt_version, provider, instance_core, game_version, artifact_sha256,
         artifact_sha1, artifact_size, artifact_path_relative, artifact_source_url, installer_version,
         install_operation_id, launch_flags_json, status, migration_id, created_at_ms, superseded_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
        newReceiptId, instanceId, 1, source, instanceCore, migration.to_mc_version,
        txn.artifact_sha256, null, txn.artifact_size, 'server/server.jar', txn.artifact_source_url,
        'migration-receipt-transaction/1', txn.operation_id ?? null, JSON.stringify([]), 'active',
        migrationId, now,
      );
      if (insert.changes !== 1) throw conflict('NEW_RECEIPT_INSERT_FAILED', '新 receipt 插入失败');
      this.#fault('new_receipt_inserted');

      const instanceUpdate = this.db.prepare(`UPDATE instance SET mc_version=?, core=?, core_version=?, updated_at_ms=?
        WHERE id=? AND state='stopped' AND mc_version=? AND core=?`).run(
        migration.to_mc_version, migration.to_core, migration.to_core_version, now,
        instanceId, migration.from_mc_version, migration.from_core,
      );
      if (instanceUpdate.changes !== 1) throw conflict('INSTANCE_CAS_FAILED', '实例 metadata CAS 失败');
      this.#fault('instance_updated');

      this.db.exec('COMMIT');
      return {
        migrationId, instanceId, receiptId: newReceiptId,
        migrationState: 'switched', txnPhase: 'receipt_committed',
        provider: source, gameVersion: migration.to_mc_version,
        artifactSha256: txn.artifact_sha256, artifactSize: txn.artifact_size,
        oldReceiptId: oldReceipt.id,
      };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }
}
