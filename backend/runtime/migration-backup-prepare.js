// Independent backup-preparation helper (task63), production-internal only.
// Requires qualified trial_attested DB + live lock + injected trial observer.
// Stages an owner-only backup of the old JAR/display metadata and records DB
// intent (txn backup_ready). It never writes the live instance/core, never
// switches migration state, never issues a receipt, and is not connected to the
// old confirm path. FS fsync and DB transaction are intentionally separate.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ERRORS } from '../core/errors.js';

const OWNER = 'migration-backup-prepare/1';
const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

function hashFdBounded(fd, size) {
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 20);
  let pos = 0;
  while (pos < size) {
    const want = Math.min(buf.length, size - pos);
    const n = fs.readSync(fd, buf, 0, want, pos);
    if (n <= 0) throw conflict('FILE_READ_INCOMPLETE', '读取提前 EOF/零进度');
    h.update(buf.subarray(0, n));
    pos += n;
  }
  if (fs.readSync(fd, buf, 0, 1, size) > 0) throw conflict('FILE_CHANGED', '文件读取期间增长');
  return h.digest('hex');
}

function openPinned(file, { expectedSize, maxBytes, code }) {
  const pre = fs.lstatSync(file);
  if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1) throw conflict(code, '必须是 single-link regular 文件');
  if (!Number.isInteger(pre.size) || pre.size <= 0 || pre.size > maxBytes
    || (expectedSize !== undefined && pre.size !== expectedSize)) {
    throw conflict(code, '大小不符合 pinned/max 约束');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
  const st = fs.fstatSync(fd);
  if (!st.isFile() || st.nlink !== 1 || st.dev !== pre.dev || st.ino !== pre.ino || st.size !== pre.size) {
    fs.closeSync(fd);
    throw conflict(code, '打开后 inode/dev/nlink/size 不一致');
  }
  return { fd, size: st.size, dev: st.dev, ino: st.ino };
}

function copyFdBounded(fd, dest, size) {
  const out = fs.openSync(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = 0;
    while (pos < size) {
      const want = Math.min(buf.length, size - pos);
      const n = fs.readSync(fd, buf, 0, want, pos);
      if (n <= 0) throw conflict('FILE_READ_INCOMPLETE', '复制提前 EOF/零进度');
      let written = 0;
      while (written < n) written += fs.writeSync(out, buf, written, n - written, pos + written);
      pos += n;
    }
    if (fs.readSync(fd, buf, 0, 1, size) > 0) throw conflict('FILE_CHANGED', '复制期间文件增长');
    fs.fsyncSync(out);
    return pos;
  } finally { fs.closeSync(out); }
}

function fsyncPath(pathname) {
  const fd = fs.openSync(pathname, fs.constants.O_RDONLY | O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function safeParentDir(file, code) {
  const dir = path.dirname(file);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw conflict(code, '父目录必须是真实目录（拒绝 symlink）');
  const real = fs.realpathSync(dir);
  if (real !== dir) throw conflict(code, '父目录不是 canonical 路径');
}

function safeRegular(file, code) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw conflict(code, '必须是 single-link regular 文件');
  return st;
}

export class MigrationBackupPrepare {
  constructor({ db, instances, receipts, locks, dataDir, resolveTrialEvidence = null,
    now = Date.now, maxEvidenceAgeMs = 10 * 60_000, faultAfter = null, afterBackup = null,
    maxArtifactBytes = 256 * 1024 * 1024, maxDisplayBytes = 64 * 1024, afterDisplayCopy = null } = {}) {
    if (!db || !instances || !receipts || !locks || !dataDir) throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.receipts = receipts;
    this.locks = locks;
    this.dataDir = fs.realpathSync(dataDir);
    this.resolveTrialEvidence = resolveTrialEvidence;
    this.now = now;
    this.maxEvidenceAgeMs = maxEvidenceAgeMs;
    this.faultAfter = faultAfter; // test-only
    this.afterBackup = afterBackup; // test-only hook writes only temp fixture
    this.maxArtifactBytes = maxArtifactBytes;
    this.maxDisplayBytes = maxDisplayBytes;
    this.afterDisplayCopy = afterDisplayCopy; // test-only
    this.backupRoot = path.join(this.dataDir, 'migration-backup');
  }

  #ensureBackupRoot() {
    if (fs.existsSync(this.backupRoot)) {
      const st = fs.lstatSync(this.backupRoot);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(this.backupRoot) !== this.backupRoot) {
        throw conflict('BACKUP_ROOT_UNSAFE', 'backupRoot 必须是 canonical 真实目录');
      }
    } else {
      fs.mkdirSync(this.backupRoot, { mode: 0o700 });
    }
    const st = fs.lstatSync(this.backupRoot);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(this.backupRoot) !== this.backupRoot) {
      throw conflict('BACKUP_ROOT_UNSAFE', 'backupRoot 必须是 canonical 真实目录');
    }
    return this.backupRoot;
  }

  #owner(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')); } catch { return null; } }

  #cleanupRun(backupId, identity) {
    try {
      if (!identity) return false;
      const target = path.join(this.backupRoot, backupId);
      if (path.dirname(path.resolve(target)) !== this.backupRoot) return false;
      const st = fs.lstatSync(target);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
      if (st.dev !== identity.dev || st.ino !== identity.ino) return false;
      const owner = this.#owner(target);
      if (owner?.owner !== OWNER || owner.backupId !== backupId) return false;
      fs.rmSync(target, { recursive: true, force: true });
      return true;
    } catch { return false; }
  }

  #fault(step) { if (this.faultAfter === step) throw Object.assign(new Error(`injected fault after ${step}`), { code: 'TEST_FAULT' }); }

  #instanceRoot(instanceId) {
    const expected = path.join(this.dataDir, 'instances', instanceId);
    const real = fs.realpathSync(expected);
    if (real !== expected) throw conflict('INSTANCE_ROOT_UNSAFE', '实例根不是 canonical manager 路径');
    return real;
  }

  #candidateRoot(migration) {
    const expected = path.join(this.dataDir, 'migration-staging', migration.id);
    const real = fs.realpathSync(expected);
    if (real !== expected) throw conflict('CANDIDATE_ROOT_UNSAFE', '候选路径不是 canonical staging 路径');
    return real;
  }

  async prepare({ migrationId, lockToken }) {
    if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    if (!this.resolveTrialEvidence) throw conflict('BACKUP_OBSERVER_UNAVAILABLE', '缺少可信 trial observer，拒绝备份准备');
    if (typeof this.locks.assertOwned !== 'function') throw conflict('BACKUP_LIVE_LOCK_REQUIRED', '需要活锁 assertOwned');

    // DB reads + live lock proof; backup is prepared outside any DB transaction.
    const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
    if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
    if (migration.state !== 'prepared') throw conflict('MIGRATION_NOT_PREPARED', `migration state=${migration.state}`);
    const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txn || txn.phase !== 'trial_attested' || !txn.trial_attestation_id) {
      throw conflict('MIGRATION_NOT_TRIAL_ATTESTED', '必须先有 trial_attested journal');
    }
    const att = this.db.prepare('SELECT * FROM instance_migration_trial_attestation WHERE id=?').get(txn.trial_attestation_id);
    if (!att || att.migration_id !== migrationId) throw conflict('TRIAL_ATTESTATION_MISSING', 'attestation 不存在/不属于该迁移');
    if (!Number.isInteger(att.attested_at_ms) || att.attested_at_ms > this.now() || this.now() - att.attested_at_ms > this.maxEvidenceAgeMs) {
      throw conflict('TRIAL_EVIDENCE_STALE', 'attestation 过期');
    }
    const evidence = await this.resolveTrialEvidence(att.id);
    if (!evidence || evidence.evidenceId !== att.id || evidence.migrationId !== migrationId
      || evidence.instanceId !== migration.instance_id) {
      throw conflict('TRIAL_EVIDENCE_MISMATCH', 'observer evidence 与 attestation 不一致');
    }
    if (evidence.observedAtMs !== att.attested_at_ms) throw conflict('TRIAL_EVIDENCE_MISMATCH', 'evidence freshness 不一致');
    const lock = this.db.prepare('SELECT instance_id,purpose,owner_token FROM instance_operation_lock WHERE instance_id=?').get(migration.instance_id);
    if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) {
      throw conflict('BACKUP_LOCK_PROOF_MISSING', '实例锁 proof 不匹配');
    }
    this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });

    const instance = this.instances.get(migration.instance_id);
    if (!instance || instance.deletedAtMs != null || instance.state !== 'stopped') throw conflict('INSTANCE_NOT_STOPPED', '实例必须 stopped');
    const oldReceipt = this.receipts.getActive(migration.instance_id);
    if (!oldReceipt) throw conflict('OLD_RECEIPT_MISSING', '缺少 active 旧 receipt');
    if (txn.old_receipt_id !== oldReceipt.id) throw conflict('OLD_RECEIPT_MISMATCH', 'journal old_receipt_id 不一致');
    if (!SHA_RE.test(String(oldReceipt.artifactSha256 ?? '')) || !Number.isInteger(oldReceipt.artifactSize)) {
      throw conflict('OLD_RECEIPT_INVALID', '旧 receipt 字段不完整');
    }
    if (evidence.oldReceiptId !== oldReceipt.id) throw conflict('TRIAL_EVIDENCE_MISMATCH', 'evidence old receipt 不一致');

    // Fixed candidate path/layout; read-only, never write live instance/core.
    const candidateRoot = this.#candidateRoot(migration);
    const candidateJar = path.join(candidateRoot, 'server', 'server.jar');
    safeParentDir(candidateJar, 'CANDIDATE_JAR_UNSAFE');
    const candidatePin = openPinned(candidateJar, { expectedSize: txn.artifact_size, maxBytes: this.maxArtifactBytes, code: 'CANDIDATE_JAR_UNSAFE' });
    let candidateSha;
    try { candidateSha = hashFdBounded(candidatePin.fd, candidatePin.size); } finally { fs.closeSync(candidatePin.fd); }
    const candidate = { sha256: candidateSha, size: candidatePin.size };
    if (candidate.sha256 !== txn.candidate_jar_sha256 || candidate.sha256 !== txn.artifact_sha256
      || candidate.size !== txn.artifact_size || candidate.sha256 !== evidence.candidateSha256
      || candidate.size !== evidence.candidateSize) {
      throw conflict('CANDIDATE_JAR_MISMATCH', '候选 JAR hash/size 与 journal/evidence 不一致');
    }
    this.#fault('candidate_verified');

    const instanceRoot = this.#instanceRoot(migration.instance_id);
    const liveJar = path.join(instanceRoot, 'server', 'server.jar');
    safeParentDir(liveJar, 'OLD_JAR_UNSAFE');
    const livePin = openPinned(liveJar, { expectedSize: oldReceipt.artifactSize, maxBytes: this.maxArtifactBytes, code: 'OLD_JAR_UNSAFE' });
    let liveSha;
    try { liveSha = hashFdBounded(livePin.fd, livePin.size); } finally { fs.closeSync(livePin.fd); }
    const live = { sha256: liveSha, size: livePin.size };
    if (live.sha256 !== oldReceipt.artifactSha256 || live.size !== oldReceipt.artifactSize
      || live.sha256 !== evidence.oldJarSha256 || live.size !== evidence.oldJarSize) {
      throw conflict('OLD_JAR_MISMATCH', '旧 JAR hash/size 与 receipt/evidence 不一致');
    }
    this.#fault('old_jar_verified');

    const backupId = migrationId;
    const backupDir = path.join(this.backupRoot, backupId);
    let created = false;
    let identity = null;
    try {
      this.#ensureBackupRoot();
      try { fs.mkdirSync(backupDir, { mode: 0o700 }); } catch (e) {
        if (e.code === 'EEXIST') throw conflict('BACKUP_EXISTS', '备份目录已存在；绝不清理 preexisting');
        throw e;
      }
      created = true;
      const lst = fs.lstatSync(backupDir);
      identity = { dev: lst.dev, ino: lst.ino };
      fs.mkdirSync(path.join(backupDir, 'server'), { mode: 0o700 });
      fs.mkdirSync(path.join(backupDir, 'display'), { mode: 0o700 });
      fs.writeFileSync(path.join(backupDir, 'owner.json'), JSON.stringify({ owner: OWNER, backupId, migrationId, instanceId: migration.instance_id, createdAt: new Date(this.now()).toISOString() }, null, 2) + '\n', { mode: 0o600 });
      const backupJar = path.join(backupDir, 'server', 'server.jar');
      const copyPin = openPinned(liveJar, { expectedSize: live.size, maxBytes: this.maxArtifactBytes, code: 'OLD_JAR_UNSAFE' });
      try { copyFdBounded(copyPin.fd, backupJar, copyPin.size); } finally { fs.closeSync(copyPin.fd); }
      fs.chmodSync(backupJar, 0o444);
      fsyncPath(backupJar);
      const backupCheck = openPinned(backupJar, { expectedSize: live.size, maxBytes: this.maxArtifactBytes, code: 'BACKUP_COPY_MISMATCH' });
      let backupSha;
      try { backupSha = hashFdBounded(backupCheck.fd, backupCheck.size); } finally { fs.closeSync(backupCheck.fd); }
      if (backupSha !== live.sha256) throw conflict('BACKUP_COPY_MISMATCH', '备份 JAR 校验失败');
      const displaySource = path.join(instanceRoot, '.mc-core.json');
      let displaySha = null;
      if (fs.existsSync(displaySource)) {
        safeParentDir(displaySource, 'DISPLAY_META_UNSAFE');
        const displayPin = openPinned(displaySource, { maxBytes: this.maxDisplayBytes, code: 'DISPLAY_META_UNSAFE' });
        const displayTarget = path.join(backupDir, 'display', '.mc-core.json');
        try {
          displaySha = hashFdBounded(displayPin.fd, displayPin.size);
          copyFdBounded(displayPin.fd, displayTarget, displayPin.size);
        } finally { fs.closeSync(displayPin.fd); }
        fs.chmodSync(displayTarget, 0o444);
        fsyncPath(displayTarget);
        if (typeof this.afterDisplayCopy === 'function') await this.afterDisplayCopy({ displayTarget, backupId });
        const displayCheck = openPinned(displayTarget, { expectedSize: displayPin.size, maxBytes: this.maxDisplayBytes, code: 'BACKUP_DISPLAY_UNSAFE' });
        let copiedDisplaySha;
        try { copiedDisplaySha = hashFdBounded(displayCheck.fd, displayCheck.size); } finally { fs.closeSync(displayCheck.fd); }
        if (copiedDisplaySha !== displaySha) throw conflict('BACKUP_DISPLAY_MISMATCH', '备份 display 元数据 hash 不一致');
      }
      this.#fault('backup_copied');

      const manifest = {
        schemaVersion: 1, kind: 'migration-backup', backupId, migrationId,
        oldReceiptId: oldReceipt.id, oldJarSha256: live.sha256, oldJarSize: live.size,
        displayMetaSha256: displaySha, candidateSha256: candidate.sha256, candidateSize: candidate.size,
        createdAtMs: this.now(), owner: OWNER,
      };
      const manifestPath = path.join(backupDir, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
      fsyncPath(manifestPath);
      fsyncPath(path.join(backupDir, 'server'));
      fsyncPath(path.join(backupDir, 'display'));
      fsyncPath(backupDir);
      const manifestPin = openPinned(manifestPath, { maxBytes: this.maxDisplayBytes, code: 'MANIFEST_UNSAFE' });
      let manifestSha;
      try { manifestSha = hashFdBounded(manifestPin.fd, manifestPin.size); } finally { fs.closeSync(manifestPin.fd); }
      this.#fault('manifest_written');
      if (typeof this.afterBackup === 'function') await this.afterBackup({ backupId, migrationId });

      // DB intent only; no live writes/switch/receipt. Separate from FS fsync.
      this.#fault('db_intent_written');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Recheck lock/journal/receipt inside the same write transaction (no TOCTOU).
        this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });
        const migNow = this.db.prepare('SELECT state,instance_id FROM instance_migration WHERE id=?').get(migrationId);
        if (!migNow || migNow.state !== 'prepared' || migNow.instance_id !== migration.instance_id) throw conflict('MIGRATION_CHANGED', 'DB intent 前迁移变化');
        const txnNow = this.db.prepare('SELECT phase,trial_attestation_id,candidate_jar_sha256,artifact_sha256 FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
        if (!txnNow || txnNow.phase !== 'trial_attested' || txnNow.trial_attestation_id !== att.id
          || txnNow.candidate_jar_sha256 !== candidate.sha256 || txnNow.artifact_sha256 !== candidate.sha256) {
          throw conflict('MIGRATION_CHANGED', 'DB intent 前 journal 变化');
        }
        const receiptNow = this.receipts.getActive(migration.instance_id);
        if (!receiptNow || receiptNow.id !== oldReceipt.id || receiptNow.artifactSha256 !== oldReceipt.artifactSha256) {
          throw conflict('OLD_RECEIPT_CHANGED', 'DB intent 前旧 receipt 变化');
        }
        const instNow = this.instances.get(migration.instance_id);
        if (!instNow || instNow.state !== 'stopped' || instNow.deletedAtMs != null
          || instNow.core !== migration.from_core || instNow.mcVersion !== migration.from_mc_version) {
          throw conflict('INSTANCE_CHANGED', 'DB intent 前实例变化');
        }
        if (this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(migration.instance_id).c > 0) {
          throw conflict('INSTANCE_PROCESS_PRESENT', 'DB intent 前出现进程记录');
        }
        const attNow = this.db.prepare('SELECT * FROM instance_migration_trial_attestation WHERE id=?').get(att.id);
        if (!attNow || attNow.migration_id !== migrationId || attNow.artifact_sha256 !== candidate.sha256
          || attNow.candidate_jar_sha256 !== candidate.sha256 || attNow.runtime_id !== att.runtime_id
          || attNow.attested_at_ms !== att.attested_at_ms || attNow.evidence_sha256 !== att.evidence_sha256) {
          throw conflict('TRIAL_ATTESTATION_CHANGED', 'DB intent 前 attestation 变化');
        }
        const upd = this.db.prepare(`UPDATE instance_migration_txn
          SET phase='backup_ready', backup_dir=?, backup_manifest_json=?, updated_at_ms=?
          WHERE migration_id=? AND phase='trial_attested'`).run(
          backupDir, JSON.stringify({ ...manifest, manifestSha256: manifestSha }), this.now(), migrationId,
        );
        if (upd.changes !== 1) throw conflict('BACKUP_CAS_FAILED', 'journal phase CAS 失败');
        this.db.exec('COMMIT');
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        if (created) this.#cleanupRun(backupId, identity);
        throw error;
      }
      return {
        status: 'backup_ready', backupId, migrationId,
        oldJarSha256: live.sha256, oldJarSize: live.size,
        candidateSha256: candidate.sha256, candidateSize: candidate.size,
        manifestSha256: manifestSha, oldReceiptId: oldReceipt.id,
      };
    } catch (error) {
      if (created) this.#cleanupRun(backupId, identity);
      throw error;
    }
  }
}
