// Guarded internal crash reconciliation for migration publication phases
// (Round23). New file only; no routes/start/confirm/app wiring. It reads the
// executor's immutable intent + DB journal + actual backup/live/candidate and
// classifies unambiguous states. It performs a narrow old-live restore only for
// provable promoted-post-rename with the live lock; DB is never changed. All
// other states are preserved/blocked. Post-commit divergence is never rolled back.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ERRORS } from '../core/errors.js';

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BYTES = 256 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

function pinnedHash(file, { expectedSize = null, maxBytes = MAX_BYTES, code = 'RECONCILE_FILE_UNSAFE' } = {}) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const pre = fs.fstatSync(fd);
      if (!pre.isFile() || pre.nlink !== 1 || pre.size <= 0 || pre.size > maxBytes
        || (expectedSize !== null && pre.size !== expectedSize)) throw conflict(code, '文件大小/类型不符合');
      const h = createHash('sha256');
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = 0;
      while (pos < pre.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, pre.size - pos), pos);
        if (n <= 0) throw conflict(code, '读取提前 EOF/零进度');
        h.update(buf.subarray(0, n));
        pos += n;
      }
      if (fs.readSync(fd, buf, 0, 1, pre.size) > 0) throw conflict(code, '读取期间文件增长');
      const post = fs.fstatSync(fd);
      if (!post.isFile() || post.nlink !== 1 || post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) {
        throw conflict(code, '读取期间 inode 变化');
      }
      return { sha256: h.digest('hex'), size: pre.size };
    } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict(code, '文件不可读（安全受限）');
  }
}

function pinnedText(file, maxBytes, code) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > maxBytes || (st.mode & 0o222) !== 0) throw conflict(code, '文件大小/类型/只读模式不符合');
      const buf = Buffer.allocUnsafe(st.size);
      let pos = 0;
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, pos, st.size - pos, pos);
        if (n <= 0) throw conflict(code, '读取提前 EOF/零进度');
        pos += n;
      }
      const post = fs.fstatSync(fd);
      if (!post.isFile() || post.nlink !== 1 || post.dev !== st.dev || post.ino !== st.ino || post.size !== st.size) throw conflict(code, '读取期间文件变化');
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict(code, '文件不可读（安全受限）');
  }
}

function fsyncPath(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    fs.fsyncSync(fd);
  } catch { throw conflict('RECONCILE_FSYNC_FAILED', 'fsync 失败，fail-closed'); }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

function assertManagerPath(file, root) {
  try {
    const realRoot = fs.realpathSync(root);
    const target = path.resolve(file);
    const rel = path.relative(realRoot, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw conflict('RECONCILE_PATH_UNSAFE', '路径不在 manager root');
    let cur = realRoot;
    for (const part of rel.split(path.sep).slice(0, -1)) {
      cur = path.join(cur, part);
      const st = fs.lstatSync(cur);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(cur) !== cur) throw conflict('RECONCILE_PATH_UNSAFE', '祖先目录不安全');
    }
    return target;
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict('RECONCILE_PATH_UNSAFE', '路径不可用');
  }
}

function canonicalDir(dir, code) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw conflict(code, '目录不安全');
    return dir;
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict(code, '目录不可用');
  }
}

export class MigrationPublicationReconciler {
  constructor({ db, instances, receipts, locks, dataDir, now = Date.now, faultAfter = null } = {}) {
    if (!db || !instances || !receipts || !locks || !dataDir) throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.receipts = receipts;
    this.locks = locks;
    this.dataDir = fs.realpathSync(dataDir);
    this.now = now;
    this.faultAfter = faultAfter; // test-only
  }

  #fault(step) { if (this.faultAfter === step) throw Object.assign(new Error(`injected fault after ${step}`), { code: 'TEST_FAULT' }); }

  #restoreOld(liveJar, backupJar, expectedSha, expectedSize, gate = null) {
    if (!Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > MAX_BYTES) throw conflict('RECONCILE_BACKUP_MISMATCH', 'expectedSize 越界');
    assertManagerPath(liveJar, this.dataDir);
    assertManagerPath(backupJar, this.dataDir);
    const tmp = path.join(path.dirname(liveJar), `.reconcile-restore-${createHash('sha256').update(`${this.now()}`).digest('hex').slice(0, 16)}`);
    const inFd = fs.openSync(backupJar, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    let outFd = null;
    let moved = false;
    try {
      const pre = fs.fstatSync(inFd);
      if (!pre.isFile() || pre.nlink !== 1 || pre.size !== expectedSize || expectedSize <= 0 || expectedSize > MAX_BYTES) throw conflict('RECONCILE_BACKUP_MISMATCH', 'backup 大小/类型不符合');
      outFd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
      const h = createHash('sha256');
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = 0;
      while (pos < expectedSize) {
        const n = fs.readSync(inFd, buf, 0, Math.min(buf.length, expectedSize - pos), pos);
        if (n <= 0) throw conflict('RECONCILE_BACKUP_MISMATCH', 'backup 读取提前 EOF/零进度');
        h.update(buf.subarray(0, n));
        let written = 0;
        while (written < n) written += fs.writeSync(outFd, buf, written, n - written, pos + written);
        pos += n;
      }
      const post = fs.fstatSync(inFd);
      if (!post.isFile() || post.nlink !== 1 || post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) throw conflict('RECONCILE_BACKUP_MISMATCH', 'backup inode 变化');
      if (h.digest('hex') !== expectedSha) throw conflict('RECONCILE_BACKUP_MISMATCH', 'backup hash 不符合');
      fs.fsyncSync(outFd);
      this.#fault('fsync_temp');
      fs.closeSync(outFd); outFd = null;
      assertManagerPath(liveJar, this.dataDir);
      if (typeof gate === 'function') gate();
      fs.renameSync(tmp, liveJar);
      moved = true;
      fsyncPath(liveJar);
      fsyncPath(path.dirname(liveJar));
      fsyncPath(path.dirname(backupJar));
      const check = pinnedHash(liveJar, { expectedSize, code: 'RECONCILE_RESTORE_MISMATCH' });
      if (check.sha256 !== expectedSha) throw conflict('RECONCILE_RESTORE_MISMATCH', 'live 恢复 hash 不符合');
      return true;
    } finally {
      try { fs.closeSync(inFd); } catch { /* ignore */ }
      if (outFd !== null) { try { fs.closeSync(outFd); } catch { /* ignore */ } }
      // Never remove tmp after rename: a replacement at the same path must not be deleted.
      // If not moved, .reconcile-restore-* is intentionally retained as evidence.
    }
  }

  #assertAncestors(pathname, root) {
    const realRoot = fs.realpathSync(root);
    const target = path.resolve(pathname);
    const rel = path.relative(realRoot, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw conflict('RECONCILE_PATH_UNSAFE', 'candidate 不在 root');
    let cur = realRoot;
    for (const part of rel.split(path.sep).slice(0, -1)) {
      cur = path.join(cur, part);
      const st = fs.lstatSync(cur);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(cur) !== cur) {
        throw conflict('RECONCILE_PATH_UNSAFE', 'candidate 祖先不安全');
      }
    }
  }

  #candidateAbsent(candidateJar, root) {
    this.#assertAncestors(candidateJar, root);
    try {
      const st = fs.lstatSync(candidateJar);
      if (st.isSymbolicLink()) throw conflict('RECONCILE_CANDIDATE_UNSAFE', 'candidate 末级 symlink');
      return false;
    } catch (e) {
      if (e?.details?.code) throw e;
      if (e.code === 'ENOENT') return true;
      throw conflict('RECONCILE_CANDIDATE_UNSAFE', 'candidate 状态不可证');
    }
  }

  #restoreGate({ migrationId, migration, instanceRoot, oldReceipt, manifest, intent, lockToken }) {
    // Synchronous, last-moment proof immediately before rename.
    const mig = this.db.prepare('SELECT state,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version FROM instance_migration WHERE id=?').get(migrationId);
    const txn = this.db.prepare('SELECT phase,commit_nonce,java_runtime_id,java_snapshot_json,old_receipt_id,candidate_jar_sha256,artifact_sha256 FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    const inst = this.db.prepare('SELECT state,mc_version,core,root_dir,deleted_at_ms FROM instance WHERE id=?').get(migration.instance_id);
    const active = this.receipts.getActive(migration.instance_id);
    if (!mig || mig.state !== 'prepared' || mig.instance_id !== migration.instance_id
      || mig.from_mc_version !== migration.from_mc_version || mig.from_core !== migration.from_core
      || mig.to_mc_version !== migration.to_mc_version || mig.to_core !== migration.to_core) throw conflict('RECONCILE_RESTORE_GATE_FAILED', 'migration identity 不匹配');
    if (!txn || txn.phase !== 'promoted' || txn.commit_nonce !== intent.commitNonce
      || txn.old_receipt_id !== oldReceipt.id || txn.old_receipt_id !== manifest.oldReceiptId
      || txn.candidate_jar_sha256 !== manifest.candidateSha256 || txn.artifact_sha256 !== manifest.candidateSha256
      || !txn.java_runtime_id || !txn.java_snapshot_json) throw conflict('RECONCILE_RESTORE_GATE_FAILED', 'journal/nonce/runtime 不匹配');
    if (!inst || inst.deleted_at_ms != null || inst.state !== 'stopped'
      || inst.mc_version !== migration.from_mc_version || inst.core !== migration.from_core
      || fs.realpathSync(inst.root_dir) !== fs.realpathSync(instanceRoot)) throw conflict('RECONCILE_RESTORE_GATE_FAILED', 'instance 不匹配');
    if (!active || active.id !== oldReceipt.id || active.id !== txn.old_receipt_id
      || active.artifactSha256 !== manifest.oldJarSha256 || active.artifactSize !== manifest.oldJarSize) throw conflict('RECONCILE_RESTORE_GATE_FAILED', 'old active receipt 不匹配');
    if (this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(migration.instance_id).c > 0) throw conflict('RECONCILE_RESTORE_GATE_FAILED', 'process row present');
    const other = this.db.prepare("SELECT id FROM instance_migration WHERE instance_id=? AND id<>? AND state IN ('prepared','switched') LIMIT 1").get(migration.instance_id, migrationId);
    if (other) throw conflict('RECONCILE_RESTORE_GATE_FAILED', 'other active migration');
    this.locks.assertOwned(migration.instance_id, lockToken, { purpose: 'core-write' });
  }

  async reconcile({ migrationId, lockToken }) {
    if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
    if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
    const lock = this.db.prepare('SELECT instance_id,purpose,owner_token FROM instance_operation_lock WHERE instance_id=?').get(migration.instance_id);
    if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) throw conflict('RECONCILE_LOCK_PROOF_MISSING', '实例锁 proof 不匹配');
    this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });

    const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txn) throw conflict('RECONCILE_JOURNAL_MISSING', '缺少 journal');
    let manifest;
    try { manifest = JSON.parse(txn.backup_manifest_json); } catch { throw conflict('RECONCILE_JOURNAL_INVALID', 'manifest 不可解析'); }
    if (!manifest || manifest.backupId !== migrationId || !SHA_RE.test(String(manifest.oldJarSha256 ?? ''))) {
      throw conflict('RECONCILE_JOURNAL_INVALID', 'manifest 字段不合法');
    }
    const oldReceipt = this.receipts.getActive(migration.instance_id);
    if (!oldReceipt) throw conflict('RECONCILE_OLD_RECEIPT_MISSING', '缺少 active 旧 receipt');
    const instanceRoot = canonicalDir(path.join(this.dataDir, 'instances', migration.instance_id), 'RECONCILE_PATH_UNSAFE');
    const backupRoot = canonicalDir(path.join(this.dataDir, 'migration-backup'), 'RECONCILE_PATH_UNSAFE');
    const stagingRoot = canonicalDir(path.join(this.dataDir, 'migration-staging'), 'RECONCILE_PATH_UNSAFE');
    const intentRoot = canonicalDir(path.join(this.dataDir, 'migration-publication-intent'), 'RECONCILE_PATH_UNSAFE');
    const intentPath = path.join(intentRoot, `${migrationId}.json`);
    let intent = null;
    try { intent = JSON.parse(pinnedText(intentPath, 64 * 1024, 'RECONCILE_INTENT_UNSAFE')); } catch { intent = null; }
    const liveJar = path.join(instanceRoot, 'server', 'server.jar');
    const backupJar = path.join(backupRoot, migrationId, 'server', 'server.jar');
    const candidateJar = path.join(stagingRoot, migrationId, 'server', 'server.jar');
    assertManagerPath(liveJar, this.dataDir);
    assertManagerPath(backupJar, this.dataDir);
    const manifestPath = path.join(backupRoot, migrationId, 'manifest.json');
    assertManagerPath(manifestPath, this.dataDir);
    const actualManifest = pinnedHash(manifestPath, { maxBytes: 256 * 1024, code: 'RECONCILE_INTENT_UNSAFE' });
    if (actualManifest.sha256 !== manifest.manifestSha256) throw conflict('RECONCILE_INTENT_UNSAFE', 'manager manifest bytes digest 与 DB 不一致');
    const live = pinnedHash(liveJar, { code: 'RECONCILE_LIVE_UNSAFE' });
    const backup = pinnedHash(backupJar, { expectedSize: manifest.oldJarSize, code: 'RECONCILE_BACKUP_MISMATCH' });
    const candidateAbsent = this.#candidateAbsent(candidateJar, stagingRoot);
    const candidate = candidateAbsent ? null : pinnedHash(candidateJar, { expectedSize: manifest.candidateSize, code: 'RECONCILE_CANDIDATE_UNSAFE' });
    let intentValid = false;
    if (intent) {
      try {
        intentValid = intent.schemaVersion === 1 && intent.migrationId === migrationId
          && intent.instanceId === migration.instance_id
          && UUID_RE.test(String(intent.commitNonce ?? ''))
          && intent.from && intent.to
          && intent.from.core === migration.from_core && intent.from.version === migration.from_mc_version
          && intent.from.receiptId === txn.old_receipt_id
          && intent.from.oldJarSha256 === manifest.oldJarSha256 && intent.from.oldJarSize === manifest.oldJarSize
          && intent.liveJarSha256Before === manifest.oldJarSha256
          && intent.to.core === migration.to_core && intent.to.version === migration.to_mc_version
          && intent.to.candidateSha256 === manifest.candidateSha256 && intent.to.candidateSize === manifest.candidateSize
          && intent.backupManifestSha256 === actualManifest.sha256;
        if (['promoted', 'receipt_committed'].includes(txn.phase)) {
          intentValid = intentValid && intent.commitNonce === txn.commit_nonce;
        }
      } catch { intentValid = false; }
    }
    const base = { migrationId, instanceId: migration.instance_id, intentPresent: Boolean(intent), intentValid, liveSha256: live.sha256, backupSha256: backup.sha256, candidateSha256: candidate?.sha256 ?? null };

    if (txn.phase === 'backup_ready') {
      if (live.sha256 === manifest.oldJarSha256 && oldReceipt.id === txn.old_receipt_id) {
        if (intent && !intentValid) return { ...base, status: 'blocked', classification: 'precommit_intent_invalid', action: 'preserve_evidence' };
        return { ...base, status: 'noop_old_intact', classification: intent ? 'precommit_intent_only' : 'backup_ready', action: 'none' };
      }
      return { ...base, status: 'blocked', classification: 'backup_ready_live_mismatch', action: 'none' };
    }
    if (txn.phase === 'promoted') {
      if (!intent || !intentValid) return { ...base, status: 'blocked', classification: intent ? 'promoted_intent_invalid' : 'promoted_without_intent', action: 'none' };
      if (live.sha256 === manifest.oldJarSha256) {
        return { ...base, status: 'noop_old_intact', classification: candidate ? 'promoted_pre_rename' : 'promoted_old_no_candidate', action: 'none' };
      }
      if (live.sha256 === manifest.candidateSha256 && !candidate) {
        if (backup.sha256 !== manifest.oldJarSha256 || backup.size !== manifest.oldJarSize) {
          return { ...base, status: 'blocked', classification: 'promoted_post_rename_backup_bad', action: 'none' };
        }
        this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });
        const gate = () => this.#restoreGate({ migrationId, migration, instanceRoot, oldReceipt, manifest, intent, lockToken });
        try { gate(); } catch (error) {
          return { ...base, status: 'blocked', classification: 'promoted_post_rename_gate_failed', action: 'preserve_evidence', reason: error.details?.code ?? error.code ?? null };
        }
        try {
          this.#restoreOld(liveJar, backupJar, manifest.oldJarSha256, manifest.oldJarSize, gate);
        } catch (error) {
          return { ...base, status: 'blocked', classification: 'promoted_post_rename_restore_failed', action: 'preserve_evidence', reason: error.details?.code ?? error.code ?? null };
        }
        const restored = pinnedHash(liveJar, { expectedSize: manifest.oldJarSize, code: 'RECONCILE_RESTORE_MISMATCH' });
        return { ...base, status: 'recovered_old', classification: 'promoted_post_rename', action: 'restored_old_live', liveSha256: restored.sha256 };
      }
      return { ...base, status: 'blocked', classification: 'promoted_divergent', action: 'none' };
    }
    if (txn.phase === 'receipt_committed' && migration.state === 'switched') {
      if (!intent || !intentValid) return { ...base, status: 'blocked', classification: 'postcommit_intent_invalid', action: 'preserve_evidence' };
      if (live.sha256 === manifest.candidateSha256 && oldReceipt.artifactSha256 === manifest.candidateSha256
        && oldReceipt.migrationId === migrationId) {
        return { ...base, status: 'postcommit_consistent', classification: 'committed_live_new', action: 'none' };
      }
      return { ...base, status: 'blocked', classification: 'postcommit_divergent', action: 'preserve_evidence' };
    }
    return { ...base, status: 'blocked', classification: `unrecognized_phase_${String(txn.phase)}`, action: 'none' };
  }
}
