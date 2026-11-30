// Read-only migration backup verifier (task64). It revalidates task63's
// backup_ready DB digest, manager-owned backup manifest/files, live old
// receipt/core and candidate digest. It never writes DB/files, never publishes,
// never switches, never starts a game. Trust is an in-process opaque object
// (class identity + WeakSet) with an explicit freshness policy; JSON/DB digests
// are evidence, not authority.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ERRORS } from '../core/errors.js';

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

function readPinned(file, { maxBytes, expectedSize, code, captureBytes = false }) {
  try {
    const pre = fs.lstatSync(file);
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1) throw conflict(code, '必须是 single-link regular 文件');
    if (!Number.isInteger(pre.size) || pre.size <= 0 || pre.size > maxBytes
      || (expectedSize !== undefined && pre.size !== expectedSize)) throw conflict(code, '大小不符合约束');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.dev !== pre.dev || st.ino !== pre.ino || st.size !== pre.size) {
        throw conflict(code, '打开后 inode/nlink/size 不一致');
      }
      const h = createHash('sha256');
      const chunks = [];
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = 0;
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (n <= 0) throw conflict(code, '读取提前 EOF/零进度');
        const part = buf.subarray(0, n);
        h.update(part);
        if (captureBytes) chunks.push(Buffer.from(part));
        pos += n;
      }
      if (fs.readSync(fd, buf, 0, 1, st.size) > 0) throw conflict(code, '读取期间文件增长');
      return { sha256: h.digest('hex'), size: st.size, bytes: captureBytes ? Buffer.concat(chunks) : undefined };
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error && error.details && error.details.code) throw error;
    throw conflict(code, '文件读取失败（安全受限）');
  }
}

export class BackupVerification {
  #data;
  constructor(data) { this.#data = Object.freeze({ ...data }); }
  get status() { return this.#data.status; }
  get migrationId() { return this.#data.migrationId; }
  get instanceId() { return this.#data.instanceId; }
  get verifiedAtMs() { return this.#data.verifiedAtMs; }
  get digest() { return this.#data.digest; }
  toJSON() { return { status: this.status, migrationId: this.migrationId, instanceId: this.instanceId, verifiedAtMs: this.verifiedAtMs, digest: this.digest }; }
}

export class MigrationBackupVerifier {
  constructor({ db, instances, receipts, locks, dataDir, now = Date.now,
    maxBytes = 256 * 1024 * 1024, manifestMaxBytes = 256 * 1024, maxVerificationAgeMs = 5 * 60_000 } = {}) {
    if (!db || !instances || !receipts || !locks || !dataDir) throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.receipts = receipts;
    this.locks = locks;
    this.dataDir = fs.realpathSync(dataDir);
    this.now = now;
    this.maxBytes = maxBytes;
    this.manifestMaxBytes = manifestMaxBytes;
    this.maxVerificationAgeMs = maxVerificationAgeMs;
    this.trusted = new WeakSet();
    this.backupRoot = path.join(this.dataDir, 'migration-backup');
    this.stagingRoot = path.join(this.dataDir, 'migration-staging');
  }

  #safeDir(dir, code) {
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw conflict(code, '必须是 canonical 真实目录');
      return dir;
    } catch (error) {
      if (error?.details?.code) throw error;
      throw conflict(code, '目录读取失败（安全受限）');
    }
  }

  #safeChild(parent, child, code) {
    try {
      const target = path.join(parent, child);
      if (path.dirname(target) !== parent || path.basename(target) !== child) throw conflict(code, 'child 不合法');
      const st = fs.lstatSync(target);
      if (!st.isDirectory() || st.isSymbolicLink()) throw conflict(code, 'child 必须是真实目录（拒绝 symlink）');
      return target;
    } catch (error) {
      if (error?.details?.code) throw error;
      throw conflict(code, '子目录读取失败（安全受限）');
    }
  }

  async verify({ migrationId, lockToken }) {
    if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    if (typeof this.locks.assertOwned !== 'function') throw conflict('BACKUP_VERIFY_LIVE_LOCK_REQUIRED', '需要活锁 assertOwned');

    const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
    if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
    const lock = this.db.prepare('SELECT instance_id,purpose,owner_token FROM instance_operation_lock WHERE instance_id=?').get(migration.instance_id);
    if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) {
      throw conflict('BACKUP_VERIFY_LOCK_PROOF_MISSING', '实例锁 proof 不匹配');
    }
    this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });

    const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txn || txn.phase !== 'backup_ready') throw conflict('BACKUP_NOT_READY', 'txn 不是 backup_ready');
    if (!txn.backup_manifest_json || !SHA_RE.test(String(txn.candidate_jar_sha256 ?? ''))
      || txn.artifact_sha256 !== txn.candidate_jar_sha256) {
      throw conflict('BACKUP_DB_INTENT_INVALID', 'DB backup intent/candidate 不完整');
    }
    let dbManifest;
    try { dbManifest = JSON.parse(txn.backup_manifest_json); } catch { throw conflict('BACKUP_DB_INTENT_INVALID', 'DB manifest 不可解析'); }
    if (!dbManifest || dbManifest.kind !== 'migration-backup' || dbManifest.backupId !== migrationId
      || dbManifest.migrationId !== migrationId || !SHA_RE.test(String(dbManifest.manifestSha256 ?? ''))) {
      throw conflict('BACKUP_DB_INTENT_INVALID', 'DB manifest 字段不合法');
    }

    if (migration.state !== 'prepared') throw conflict('MIGRATION_NOT_PREPARED', 'migration 不是 prepared');
    const instance = this.instances.get(migration.instance_id);
    if (!instance || instance.deletedAtMs != null || instance.state !== 'stopped') throw conflict('INSTANCE_NOT_STOPPED', '实例必须 stopped');
    if (instance.core !== migration.from_core || instance.mcVersion !== migration.from_mc_version) {
      throw conflict('INSTANCE_CORE_VERSION_MISMATCH', '实例 core/version 与迁移 from 不一致');
    }
    if (this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(migration.instance_id).c > 0) {
      throw conflict('INSTANCE_PROCESS_PRESENT', '实例存在进程记录');
    }
    const oldReceipt = this.receipts.getActive(migration.instance_id);
    if (!oldReceipt || oldReceipt.id !== dbManifest.oldReceiptId) throw conflict('LIVE_RECEIPT_MISMATCH', '旧 receipt 与备份不一致');
    if (oldReceipt.artifactSha256 !== dbManifest.oldJarSha256 || oldReceipt.artifactSize !== dbManifest.oldJarSize) {
      throw conflict('LIVE_RECEIPT_MISMATCH', '旧 receipt sha/size 与备份不一致');
    }

    const backupRoot = path.join(this.dataDir, 'migration-backup');
    const stagingRoot = path.join(this.dataDir, 'migration-staging');
    if (this.#safeDir(backupRoot, 'BACKUP_PATH_UNSAFE') !== backupRoot) throw conflict('BACKUP_PATH_UNSAFE', 'backupRoot 非 canonical');
    const backupDir = this.#safeChild(backupRoot, migrationId, 'BACKUP_PATH_UNSAFE');
    const manifestPath = path.join(backupDir, 'manifest.json');
    const actualManifest = readPinned(manifestPath, { maxBytes: this.manifestMaxBytes, code: 'BACKUP_MANIFEST_MISMATCH', captureBytes: true });
    if (actualManifest.sha256 !== dbManifest.manifestSha256) throw conflict('BACKUP_MANIFEST_MISMATCH', 'manifest sha 与 DB digest 不一致');
    let manifest;
    try { manifest = JSON.parse(actualManifest.bytes.toString('utf8')); } catch { throw conflict('BACKUP_MANIFEST_MISMATCH', 'manifest 不可解析'); }
    for (const key of ['backupId', 'migrationId', 'oldReceiptId', 'oldJarSha256', 'candidateSha256']) {
      if (JSON.stringify(manifest[key]) !== JSON.stringify(dbManifest[key])) throw conflict('BACKUP_MANIFEST_MISMATCH', `manifest ${key} 与 DB 不一致`);
    }
    if (manifest.oldJarSize !== dbManifest.oldJarSize || manifest.candidateSize !== dbManifest.candidateSize) {
      throw conflict('BACKUP_MANIFEST_MISMATCH', 'manifest size 与 DB 不一致');
    }

    const serverDir = this.#safeChild(backupDir, 'server', 'BACKUP_JAR_MISMATCH');
    const backupJar = path.join(serverDir, 'server.jar');
    const backupJarInfo = readPinned(backupJar, { maxBytes: this.maxBytes, code: 'BACKUP_JAR_MISMATCH' });
    if (backupJarInfo.sha256 !== manifest.oldJarSha256 || backupJarInfo.size !== manifest.oldJarSize) {
      throw conflict('BACKUP_JAR_MISMATCH', '备份旧 JAR 与 manifest 不一致');
    }
    const displayDir = this.#safeChild(backupDir, 'display', 'BACKUP_DISPLAY_MISMATCH');
    const ownerRaw = readPinned(path.join(backupDir, 'owner.json'), { maxBytes: 4096, code: 'BACKUP_OWNER_MISMATCH', captureBytes: true });
    let owner;
    try { owner = JSON.parse(ownerRaw.bytes.toString('utf8')); } catch { throw conflict('BACKUP_OWNER_MISMATCH', 'owner 不可解析'); }
    if (owner?.owner !== 'migration-backup-prepare/1' || owner.backupId !== migrationId || owner.migrationId !== migrationId
      || owner.instanceId !== migration.instance_id) throw conflict('BACKUP_OWNER_MISMATCH', 'owner 标识与备份/实例不一致');
    if (manifest.displayMetaSha256) {
      const displayInfo = readPinned(path.join(displayDir, '.mc-core.json'), { maxBytes: 64 * 1024, code: 'BACKUP_DISPLAY_MISMATCH' });
      if (displayInfo.sha256 !== manifest.displayMetaSha256) throw conflict('BACKUP_DISPLAY_MISMATCH', 'display 元数据不一致');
    } else if (fs.existsSync(path.join(displayDir, '.mc-core.json'))) {
      throw conflict('BACKUP_DISPLAY_MISMATCH', 'manifest 未声明 display 但文件存在');
    }

    const candidateRoot = path.join(stagingRoot, migrationId);
    if (this.#safeDir(candidateRoot, 'CANDIDATE_PATH_UNSAFE') !== candidateRoot) throw conflict('CANDIDATE_PATH_UNSAFE', 'candidate root 非 canonical');
    const candidateServer = this.#safeChild(candidateRoot, 'server', 'CANDIDATE_MISMATCH');
    const candidateInfo = readPinned(path.join(candidateServer, 'server.jar'), { maxBytes: this.maxBytes, code: 'CANDIDATE_MISMATCH' });
    if (candidateInfo.sha256 !== txn.candidate_jar_sha256 || candidateInfo.size !== txn.artifact_size
      || candidateInfo.sha256 !== manifest.candidateSha256 || candidateInfo.size !== manifest.candidateSize) {
      throw conflict('CANDIDATE_MISMATCH', '候选 JAR 与 DB/manifest 不一致');
    }

    const instanceRoot = path.join(this.dataDir, 'instances', migration.instance_id);
    if (this.#safeDir(instanceRoot, 'LIVE_PATH_UNSAFE') !== instanceRoot) throw conflict('LIVE_PATH_UNSAFE', 'instance root 非 canonical');
    const liveServer = this.#safeChild(instanceRoot, 'server', 'LIVE_JAR_MISMATCH');
    const liveInfo = readPinned(path.join(liveServer, 'server.jar'), { maxBytes: this.maxBytes, code: 'LIVE_JAR_MISMATCH' });
    if (liveInfo.sha256 !== manifest.oldJarSha256 || liveInfo.size !== manifest.oldJarSize) {
      throw conflict('LIVE_JAR_MISMATCH', 'live 旧 JAR 与备份不一致');
    }

    // Recheck live lock and DB identity immediately before returning.
    this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });
    const instNow = this.instances.get(migration.instance_id);
    if (!instNow || instNow.state !== 'stopped' || instNow.deletedAtMs != null
      || instNow.core !== migration.from_core || instNow.mcVersion !== migration.from_mc_version
      || this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(migration.instance_id).c > 0) {
      throw conflict('BACKUP_DB_CHANGED', '验证期间实例/进程变化');
    }
    const txnNow = this.db.prepare('SELECT phase,backup_manifest_json,candidate_jar_sha256 FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txnNow || txnNow.phase !== 'backup_ready' || txnNow.backup_manifest_json !== txn.backup_manifest_json
      || txnNow.candidate_jar_sha256 !== txn.candidate_jar_sha256) throw conflict('BACKUP_DB_CHANGED', '验证期间 DB journal 变化');
    const liveReceiptNow = this.receipts.getActive(migration.instance_id);
    if (!liveReceiptNow || liveReceiptNow.id !== oldReceipt.id || liveReceiptNow.artifactSha256 !== oldReceipt.artifactSha256) {
      throw conflict('BACKUP_DB_CHANGED', '验证期间旧 receipt 变化');
    }

    const digest = 'sha256:' + createHash('sha256')
      .update([dbManifest.manifestSha256, manifest.oldJarSha256, manifest.candidateSha256, manifest.displayMetaSha256 ?? ''].join('\u0000'))
      .digest('hex');
    const verified = new BackupVerification({
      status: 'verified', migrationId, instanceId: migration.instance_id, verifiedAtMs: this.now(), digest,
      digestValue: { backupId: migrationId, manifest: dbManifest.manifestSha256, oldJar: manifest.oldJarSha256, candidate: manifest.candidateSha256 },
    });
    this.trusted.add(verified);
    return verified;
  }

  isTrusted(value) { return value instanceof BackupVerification && this.trusted.has(value); }

  isFresh(value, { now = this.now() } = {}) {
    // Freshness only, NOT authority; callers needing authority must pass a live lock to assertFresh.
    return this.isTrusted(value) && Number.isInteger(value.verifiedAtMs)
      && now >= value.verifiedAtMs && now - value.verifiedAtMs <= this.maxVerificationAgeMs;
  }

  assertFresh(value, { now = this.now(), lockToken, migrationId } = {}) {
    if (!this.isTrusted(value)) throw conflict('BACKUP_VERIFICATION_UNTRUSTED', '不是该 verifier 产生的 opaque verification');
    if (typeof migrationId !== 'string' || !migrationId || value.migrationId !== migrationId) {
      throw conflict('BACKUP_VERIFICATION_MIGRATION_MISMATCH', '需要显式期望 migrationId 且与 verification 一致');
    }
    if (!this.isFresh(value, { now })) throw conflict('BACKUP_VERIFICATION_STALE', 'verification 超过 freshness 窗口');
    // Authority requires the same verifier, expected migration/instance, and a still-held live lock.
    const lock = this.db.prepare('SELECT instance_id,purpose,owner_token FROM instance_operation_lock WHERE instance_id=?').get(value.instanceId);
    if (typeof lockToken !== 'string' || !lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) {
      throw conflict('BACKUP_VERIFICATION_LOCK_REQUIRED', 'freshness 不足以授权：需要同一 live lock');
    }
    this.locks.assertOwned(value.instanceId, lockToken, { purpose: lock.purpose });
    return value;
  }
}
