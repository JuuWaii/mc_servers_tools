// Local-only administrative transition: close a provably known-old-restored
// migration to rolled_back. New file only; no route/app/start/confirm/MC.
// Two steps: read-only opaque proof under lock, then explicit caller-confirmed
// commit that revalidates lock/DB nonce + full actual old hashes inside a DB
// transaction. Receipts/live files are never written.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ERRORS } from '../core/errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_BYTES = 256 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
export const KNOWN_OLD_CONFIRMATION = 'I CONFIRM KNOWN-OLD RESTORED';
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

function pinnedHash(file, { expectedSize = null, code = 'KNOWN_OLD_FILE_UNSAFE' } = {}) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const pre = fs.fstatSync(fd);
      if (!pre.isFile() || pre.nlink !== 1 || pre.size <= 0 || pre.size > MAX_BYTES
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
      if (!post.isFile() || post.nlink !== 1 || post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) throw conflict(code, '读取期间 inode 变化');
      return { sha256: h.digest('hex'), size: pre.size };
    } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict(code, '文件不可读');
  }
}

function pinnedText(file, maxBytes, code) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > maxBytes || (st.mode & 0o222) !== 0) throw conflict(code, '文件大小/类型/只读不符合');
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
    throw conflict(code, '文件不可读');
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

function assertManagerPath(file, root, code) {
  try {
    const realRoot = fs.realpathSync(root);
    const target = path.resolve(file);
    const rel = path.relative(realRoot, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw conflict(code, '路径不在 manager root');
    let cur = realRoot;
    for (const part of rel.split(path.sep).slice(0, -1)) {
      cur = path.join(cur, part);
      const st = fs.lstatSync(cur);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(cur) !== cur) throw conflict(code, '祖先目录不安全');
    }
    return target;
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict(code, '路径不可用');
  }
}

function assertDirAncestors(file, root, code) {
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(file);
  const rel = path.relative(realRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw conflict(code, '路径不在 manager root');
  let cur = realRoot;
  for (const part of rel.split(path.sep).slice(0, -1)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(cur) !== cur) throw conflict(code, '祖先目录不安全');
  }
}

export class KnownOldProof {
  #data;
  constructor(data) { this.#data = Object.freeze({ ...data }); }
  get migrationId() { return this.#data.migrationId; }
  get instanceId() { return this.#data.instanceId; }
  get verifiedAtMs() { return this.#data.verifiedAtMs; }
  get commitNonce() { return this.#data.commitNonce; }
  get digest() { return this.#data.digest; }
  toJSON() { return { migrationId: this.migrationId, instanceId: this.instanceId, verifiedAtMs: this.verifiedAtMs, digest: this.digest }; }
}

export class MigrationKnownOldTransition {
  #trusted;
  constructor({ db, instances, receipts, locks, dataDir, now = Date.now, maxProofAgeMs = 5 * 60_000 } = {}) {
    if (!db || !instances || !receipts || !locks || !dataDir) throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.receipts = receipts;
    this.locks = locks;
    this.dataDir = fs.realpathSync(dataDir);
    this.now = now;
    this.maxProofAgeMs = maxProofAgeMs;
    this.#trusted = new WeakMap();
  }

  #snapshot(migrationId) {
    const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
    if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
    const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txn) throw conflict('KNOWN_OLD_JOURNAL_MISSING', '缺少 journal');
    let manifest;
    try { manifest = JSON.parse(txn.backup_manifest_json); } catch { throw conflict('KNOWN_OLD_JOURNAL_INVALID', 'manifest 不可解析'); }
    const oldReceipt = this.receipts.getActive(migration.instance_id);
    if (!oldReceipt) throw conflict('KNOWN_OLD_RECEIPT_MISSING', '缺少 active 旧 receipt');
    const instanceRoot = canonicalDir(path.join(this.dataDir, 'instances', migration.instance_id), 'KNOWN_OLD_PATH_UNSAFE');
    const backupRoot = canonicalDir(path.join(this.dataDir, 'migration-backup'), 'KNOWN_OLD_PATH_UNSAFE');
    const stagingRoot = canonicalDir(path.join(this.dataDir, 'migration-staging'), 'KNOWN_OLD_PATH_UNSAFE');
    const intentRoot = canonicalDir(path.join(this.dataDir, 'migration-publication-intent'), 'KNOWN_OLD_PATH_UNSAFE');
    const intentPath = path.join(intentRoot, `${migrationId}.json`);
    let intent;
    try { intent = JSON.parse(pinnedText(intentPath, 64 * 1024, 'KNOWN_OLD_INTENT_UNSAFE')); } catch { throw conflict('KNOWN_OLD_INTENT_MISSING', '缺少合法 intent'); }
    const manifestPath = path.join(backupRoot, migrationId, 'manifest.json');
    assertManagerPath(manifestPath, this.dataDir, 'KNOWN_OLD_PATH_UNSAFE');
    const manifestFile = pinnedHash(manifestPath, { code: 'KNOWN_OLD_MANIFEST_UNSAFE' });
    if (manifestFile.sha256 !== manifest.manifestSha256) throw conflict('KNOWN_OLD_MANIFEST_DRIFT', 'manager manifest 实际 digest 与 DB 不一致');
    const liveJar = path.join(instanceRoot, 'server', 'server.jar');
    const backupJar = path.join(backupRoot, migrationId, 'server', 'server.jar');
    const candidateJar = path.join(stagingRoot, migrationId, 'server', 'server.jar');
    assertManagerPath(liveJar, this.dataDir, 'KNOWN_OLD_PATH_UNSAFE');
    assertManagerPath(backupJar, this.dataDir, 'KNOWN_OLD_PATH_UNSAFE');
    assertDirAncestors(candidateJar, this.dataDir, 'KNOWN_OLD_PATH_UNSAFE');
    let candidateAbsent = false;
    try { fs.lstatSync(candidateJar); } catch (e) { if (e.code === 'ENOENT') candidateAbsent = true; else throw conflict('KNOWN_OLD_CANDIDATE_UNSAFE', 'candidate 状态不可证'); }
    if (!candidateAbsent) throw conflict('KNOWN_OLD_CANDIDATE_PRESENT', 'candidate 仍存在，不是 known-old-restored');
    const live = pinnedHash(liveJar, { expectedSize: manifest.oldJarSize });
    const backup = pinnedHash(backupJar, { expectedSize: manifest.oldJarSize });
    const instance = this.db.prepare('SELECT state,mc_version,core,root_dir,deleted_at_ms FROM instance WHERE id=?').get(migration.instance_id);
    const processRows = this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(migration.instance_id).c;
    const other = this.db.prepare("SELECT id FROM instance_migration WHERE instance_id=? AND id<>? AND state IN ('prepared','switched') LIMIT 1").get(migration.instance_id, migrationId);
    const valid = migration.state === 'prepared' && txn.phase === 'promoted'
      && UUID_RE.test(String(txn.commit_nonce ?? '')) && intent.schemaVersion === 1
      && intent.migrationId === migrationId && intent.instanceId === migration.instance_id
      && intent.commitNonce === txn.commit_nonce
      && intent.from && intent.from.core === migration.from_core && intent.from.version === migration.from_mc_version
      && intent.from.receiptId === oldReceipt.id
      && intent.from.oldJarSha256 === manifest.oldJarSha256 && intent.from.oldJarSize === manifest.oldJarSize
      && intent.liveJarSha256Before === manifest.oldJarSha256
      && intent.to && intent.to.core === migration.to_core && intent.to.version === migration.to_mc_version
      && intent.to.candidateSha256 === manifest.candidateSha256 && intent.to.candidateSize === manifest.candidateSize
      && intent.backupManifestSha256 === manifestFile.sha256
      && manifest.backupId === migrationId && manifest.migrationId === migrationId
      && SHA_RE.test(String(manifest.oldJarSha256 ?? '')) && Number.isInteger(manifest.oldJarSize) && manifest.oldJarSize > 0
      && live.sha256 === manifest.oldJarSha256 && live.size === manifest.oldJarSize
      && backup.sha256 === manifest.oldJarSha256 && backup.size === manifest.oldJarSize
      && oldReceipt.id === txn.old_receipt_id
      && oldReceipt.artifactSha256 === manifest.oldJarSha256 && oldReceipt.artifactSize === manifest.oldJarSize
      && instance && instance.deleted_at_ms == null && instance.state === 'stopped'
      && instance.core === migration.from_core && instance.mc_version === migration.from_mc_version
      && fs.realpathSync(instance.root_dir) === instanceRoot
      && processRows === 0 && !other;
    if (!valid) throw conflict('KNOWN_OLD_STATE_NOT_PROVABLE', '状态不是可证明的 known-old restored');
    return { migration, txn, manifest, manifestFile, oldReceipt, instance, instanceRoot, intent, live, backup };
  }

  assertLock(instanceId, lockToken) {
    const lock = this.db.prepare('SELECT instance_id,purpose,owner_token FROM instance_operation_lock WHERE instance_id=?').get(instanceId);
    if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) throw conflict('KNOWN_OLD_LOCK_MISMATCH', '实例锁 proof 不匹配');
    this.locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose });
  }

  #digest(snap) {
    return 'sha256:' + createHash('sha256').update([snap.manifestFile.sha256, snap.live.sha256, snap.backup.sha256, snap.txn.commit_nonce].join('\u0000')).digest('hex');
  }

  async inspectKnownOld({ migrationId, lockToken }) {
    if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    const m0 = this.db.prepare('SELECT instance_id FROM instance_migration WHERE id=?').get(migrationId);
    if (!m0) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
    this.assertLock(m0.instance_id, lockToken);
    const snap = this.#snapshot(migrationId);
    const digest = this.#digest(snap);
    const proof = new KnownOldProof({ migrationId, instanceId: snap.migration.instance_id, verifiedAtMs: this.now(), digest });
    this.#trusted.set(proof, { instanceId: snap.migration.instance_id, lockToken, digest, commitNonce: snap.txn.commit_nonce });
    return proof;
  }

  commitRolledBack({ migrationId, lockToken, confirmation, proof }) {
    if (confirmation !== KNOWN_OLD_CONFIRMATION) throw conflict('KNOWN_OLD_CONFIRMATION_REQUIRED', '需要调用方显式最终确认');
    if (!(proof instanceof KnownOldProof)) throw conflict('KNOWN_OLD_PROOF_UNTRUSTED', 'proof 不是本实例产生');
    const binding = this.#trusted.get(proof);
    if (!binding || binding.instanceId === undefined) throw conflict('KNOWN_OLD_PROOF_UNTRUSTED', 'proof 不是本实例产生');
    if (proof.migrationId !== migrationId) throw conflict('KNOWN_OLD_PROOF_MISMATCH', 'proof migration 不匹配');
    if (binding.lockToken !== lockToken) throw conflict('KNOWN_OLD_PROOF_LOCK_MISMATCH', 'proof 绑定的 lock token 不匹配（需重新 inspect）');
    const now = this.now();
    if (now < proof.verifiedAtMs || now - proof.verifiedAtMs > this.maxProofAgeMs) throw conflict('KNOWN_OLD_PROOF_STALE', 'proof 过期');
    const m0 = this.db.prepare('SELECT instance_id FROM instance_migration WHERE id=?').get(migrationId);
    if (!m0) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
    this.assertLock(m0.instance_id, lockToken);
    const snap = this.#snapshot(migrationId);
    if (binding.digest !== proof.digest || this.#digest(snap) !== proof.digest) throw conflict('KNOWN_OLD_PROOF_DRIFT', 'proof digest 与当前 snapshot 不一致');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Full revalidation/hash AFTER BEGIN IMMEDIATE, before CAS.
      this.assertLock(snap.migration.instance_id, lockToken);
      const snapNow = this.#snapshot(migrationId);
      if (this.#digest(snapNow) !== proof.digest) throw conflict('KNOWN_OLD_PROOF_DRIFT', '事务内 snapshot digest 变化');
      if (snapNow.migration.id !== snap.migration.id || snapNow.migration.instance_id !== snap.migration.instance_id
        || snapNow.migration.from_core !== snap.migration.from_core || snapNow.migration.from_mc_version !== snap.migration.from_mc_version
        || snapNow.migration.to_core !== snap.migration.to_core || snapNow.migration.to_mc_version !== snap.migration.to_mc_version
        || snapNow.txn.commit_nonce !== binding.commitNonce || snapNow.oldReceipt.id !== snap.oldReceipt.id
        || snapNow.oldReceipt.artifactSha256 !== snap.oldReceipt.artifactSha256 || snapNow.oldReceipt.artifactSize !== snap.oldReceipt.artifactSize) {
        throw conflict('KNOWN_OLD_DB_CHANGED', '事务内 identity/receipt/nonce 变化');
      }
      const updTxn = this.db.prepare(`UPDATE instance_migration_txn SET phase='rolled_back', failure_reason=?, updated_at_ms=?
        WHERE migration_id=? AND phase='promoted' AND commit_nonce=?`).run('known-old-restored', now, migrationId, binding.commitNonce);
      if (updTxn.changes !== 1) throw conflict('KNOWN_OLD_DB_CHANGED', 'txn CAS 失败');
      const updMig = this.db.prepare(`UPDATE instance_migration SET state='rolled_back', updated_at_ms=?
        WHERE id=? AND instance_id=? AND state='prepared'`).run(now, migrationId, snap.migration.instance_id);
      if (updMig.changes !== 1) throw conflict('KNOWN_OLD_DB_CHANGED', 'migration CAS 失败');
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return { status: 'rolled_back', migrationId, instanceId: snap.migration.instance_id, commitNonce: binding.commitNonce, liveSha256: snap.live.sha256, manifestSha256: snap.manifestFile.sha256 };
  }

}
