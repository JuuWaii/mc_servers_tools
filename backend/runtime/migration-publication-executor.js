// Guarded migration publication executor slice (Round22). New file only; NOT
// wired to HTTP/app/start/confirm. It performs a temp-test artifact swap under
// the exact live migration lock, records an immutable precommit intent, then
// invokes the existing atomic receipt DB transaction. If anything fails after
// the swap it restores the verified old JAR only when the DB is provably still
// uncommitted; after commit or uncertain outcome it never restores. Lifecycle
// stays fail-closed because no reconciliation runner exists yet. No real instance roots / no game are used by this module's tests.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';
import { MigrationBackupVerifier } from './migration-backup-verifier.js';
import { MigrationReceiptTransaction } from './migration-receipt-transaction.js';

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

function hashFile(file, { expectedSize = null, maxBytes = MAX_FILE_BYTES, code = 'PUBLICATION_FILE_UNSAFE' } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.nlink !== 1 || pre.size <= 0 || pre.size > maxBytes
      || (expectedSize !== null && pre.size !== expectedSize)) throw conflict(code, '文件必须是 regular/single-link 且大小受限');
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
      throw conflict(code, '读取期间 inode/dev/nlink/size 变化');
    }
    return { sha256: h.digest('hex'), size: pre.size };
  } finally { fs.closeSync(fd); }
}

function fsyncPath(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    fs.fsyncSync(fd);
  } catch {
    throw conflict('PUBLICATION_FSYNC_FAILED', 'fsync 失败，fail-closed');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

function safeParentDir(file, code) {
  const dir = path.dirname(file);
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
      throw conflict(code, '父目录必须是 canonical 真实目录（拒绝 symlink）');
    }
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict(code, '父目录不可用');
  }
}

function assertManagerPath(file, root, code) {
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(file);
  const rel = path.relative(realRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw conflict(code, '路径不在 manager root 内');
  let cur = realRoot;
  const parts = rel.split(path.sep);
  for (const part of parts.slice(0, -1)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(cur) !== cur) throw conflict(code, '祖先目录必须是 canonical 真实目录');
  }
  const st = fs.lstatSync(target);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw conflict(code, '目标必须是 single-link regular 文件');
  return target;
}

function canonicalDir(dir, code) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw conflict(code, '必须是 canonical 真实目录');
    return dir;
  } catch (e) {
    if (e?.details?.code) throw e;
    throw conflict(code, '目录不可用');
  }
}

function canonicalWorldPath(root, rel) {
  const realRoot = fs.realpathSync(root);
  const abs = path.resolve(realRoot, rel);
  const real = fs.realpathSync(abs);
  if (real !== path.join(realRoot, rel)) throw new Error('canonical mismatch');
  const level = path.join(real, 'level.dat');
  const st = fs.lstatSync(level);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0) throw new Error('level.dat unsafe');
  return real;
}

const ALLOWED_TOP_DIRS = new Set(['server', 'logs', 'config', 'plugins', 'mods', 'libraries', 'cache', 'backups', 'tmp']);
const ALLOWED_TOP_FILES = new Set(['.mc-core.json', 'owner.json', 'server.properties', 'eula.txt', 'ops.json', 'whitelist.json', 'usercache.json',
  'banned-ips.json', 'banned-players.json', 'bukkit.yml', 'spigot.yml', 'paper-global.yml', 'paper-world-defaults.yml']);
function isWorldLooking(name) { return /^world(?:$|[._-])/i.test(name); }

function safeKnownMetadataFile(file) {
  // Bounded, no-follow regular single-link file. Used only for the explicit
  // non-world metadata allowlist; unknown names still fail closed.
  let fd = null;
  try {
    const pre = fs.lstatSync(file);
    if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1 || pre.size <= 0 || pre.size > 1024 * 1024) return false;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    return st.isFile() && st.nlink === 1 && st.dev === pre.dev && st.ino === pre.ino && st.size === pre.size && st.size <= 1024 * 1024;
  } catch { return false; }
  finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function readDeclaredWorld(instanceRoot) {
  // Bounded fd O_NOFOLLOW; canonical root/relative; fstat before/after same inode.
  const rootStat = fs.lstatSync(instanceRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('root unsafe');
  const realRoot = fs.realpathSync(instanceRoot);
  const propsPath = path.join(realRoot, 'server.properties');
  let fd = null;
  try {
    fd = fs.openSync(propsPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.nlink !== 1 || pre.size <= 0 || pre.size > 1024 * 1024) throw new Error('props unsafe');
    const buf = Buffer.allocUnsafe(pre.size);
    let pos = 0;
    while (pos < pre.size) {
      const n = fs.readSync(fd, buf, pos, pre.size - pos, pos);
      if (n <= 0) throw new Error('props short read');
      pos += n;
    }
    const post = fs.fstatSync(fd);
    if (!post.isFile() || post.nlink !== 1 || post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) throw new Error('props changed');
    if (fs.realpathSync(propsPath) !== propsPath) throw new Error('props not canonical');
    const map = new Map();
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (!line || /^\s*[#!]/.test(line)) continue;
      const m = /^\s*([A-Za-z0-9._-]+)\s*[=:]\s*(.*?)\s*$/.exec(line);
      if (m) map.set(m[1], m[2]);
    }
    const level = map.get('level-name') ?? 'world';
    const container = map.get('world-container') ?? '.';
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(level) || level === '.' || level === '..'
      || (container !== '.' && container !== './' && (!/^[A-Za-z0-9._/-]+$/.test(container) || container.split('/').includes('..')))) {
      throw new Error('props unsafe world');
    }
    return container === '.' || container === './' ? level : path.join(container, level);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  } finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function worldEvidence(db, instanceRoot, instanceId) {
  const out = { found: false, unknown: false, sources: [] };
  // Authoritative storage inventory. Any row is evidence/unknown; it is not a
  // complete-world proof. A missing/unsafe row is unknown, never "no world".
  let rows = null;
  try { rows = db.prepare('SELECT rel_path,status FROM storage_worlds WHERE instance_id=?').all(instanceId); }
  catch { out.unknown = true; out.sources.push('storage_worlds_unavailable'); }
  if (Array.isArray(rows)) {
    for (const r of rows) {
      if (r.status !== 'active') { out.unknown = true; out.sources.push('storage_worlds_nonactive'); continue; }
      try { canonicalWorldPath(instanceRoot, r.rel_path); out.found = true; out.sources.push('storage_worlds'); }
      catch { out.unknown = true; out.sources.push('storage_worlds_inconsistent'); }
    }
  }
  let declared = null;
  try { declared = readDeclaredWorld(instanceRoot); }
  catch { out.unknown = true; out.sources.push('server_properties_unsafe'); }
  if (declared !== null) {
    try { canonicalWorldPath(instanceRoot, declared); out.found = true; out.sources.push('declared_world'); }
    catch { /* declared path absent: not enough alone; top-level/inventory still checked */ }
  }
  // Top-level normalized allowlist. Unknown/hidden/custom/world-looking entries
  // fail closed; common-layout inspection is extra evidence, not completeness.
  try {
    const realRoot = fs.realpathSync(instanceRoot);
    for (const ent of fs.readdirSync(instanceRoot, { withFileTypes: true })) {
      const name = ent.name;
      const full = path.join(instanceRoot, name);
      let st;
      try { st = fs.lstatSync(full); } catch { out.unknown = true; out.sources.push('entry_unreadable'); continue; }
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
        // symlink/fifo/device for any name is not a normalized no-world sign
        out.unknown = true; out.sources.push('entry_unsafe'); continue;
      }
      if (isWorldLooking(name)) {
        if (!st.isDirectory()) { out.unknown = true; out.sources.push('world_like_file'); continue; }
        try {
          const real = fs.realpathSync(full);
          if (real !== path.join(realRoot, name)) throw new Error('canonical');
          let level;
          try { level = fs.lstatSync(path.join(full, 'level.dat')); } catch (e) {
            if (e.code !== 'ENOENT') throw e;
            // Empty skeleton world directory is an explicit normalized no-world
            // sign. Any non-empty world-looking dir without level.dat is unknown.
            if (fs.readdirSync(full).length === 0) continue;
            out.unknown = true; out.sources.push('world_like_no_level:' + name); continue;
          }
          if (level.isFile() && !level.isSymbolicLink() && level.nlink === 1 && level.size > 0) out.found = true;
          else { out.unknown = true; out.sources.push('world_like_unsafe_level:' + name); }
        } catch { out.unknown = true; out.sources.push('world_like_inconsistent:'+name); }
        continue;
      }
      if (st.isDirectory()) {
        if (!ALLOWED_TOP_DIRS.has(name)) { out.unknown = true; out.sources.push('custom_dir:'+name); continue; }
        try { if (fs.realpathSync(full) !== path.join(realRoot, name)) { out.unknown = true; out.sources.push('custom_dir_canonical'); } }
        catch { out.unknown = true; out.sources.push('custom_dir_unreadable'); }
        continue;
      }
      if (!ALLOWED_TOP_FILES.has(name)) { out.unknown = true; out.sources.push('custom_file'); continue; }
      if (!safeKnownMetadataFile(full)) { out.unknown = true; out.sources.push('metadata_unsafe:' + name); }
    }
  } catch { out.unknown = true; out.sources.push('world_scan_unreadable'); }
  return out;
}

export class MigrationPublicationExecutor {
  constructor({ db, instances, receipts, locks, dataDir, verifier = null, now = Date.now,
    faultAfter = null } = {}) {
    if (!db || !instances || !receipts || !locks || !dataDir) throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.receipts = receipts;
    this.locks = locks;
    this.dataDir = fs.realpathSync(dataDir);
    this.now = now;
    this.faultAfter = faultAfter; // test-only; never wire
    this.verifier = verifier ?? new MigrationBackupVerifier({ db, instances, receipts, locks, dataDir: this.dataDir });
    this.intentRoot = path.join(this.dataDir, 'migration-publication-intent');
    this.commit = new MigrationReceiptTransaction({ db, locks });
  }

  #fault(step) { if (this.faultAfter === step) throw Object.assign(new Error(`injected fault after ${step}`), { code: 'TEST_FAULT' }); }

  #intentRootSafe() {
    if (fs.existsSync(this.intentRoot)) {
      const st = fs.lstatSync(this.intentRoot);
      if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(this.intentRoot) !== this.intentRoot) {
        throw conflict('PUBLICATION_INTENT_UNSAFE', 'intent root 必须是 canonical 真实目录');
      }
    } else {
      fs.mkdirSync(this.intentRoot, { mode: 0o700 });
    }
    return canonicalDir(this.intentRoot, 'PUBLICATION_INTENT_UNSAFE');
  }

  #restoreOld(liveJar, backupJar, expectedSha, expectedSize, managerRoot) {
    assertManagerPath(liveJar, managerRoot, 'PUBLICATION_ROLLBACK_PATH_UNSAFE');
    assertManagerPath(backupJar, managerRoot, 'PUBLICATION_ROLLBACK_PATH_UNSAFE');
    const tmp = path.join(path.dirname(liveJar), `.restore-${uuidv7(this.now())}`);
    const inFd = fs.openSync(backupJar, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    let outFd = null;
    let moved = false;
    try {
      const pre = fs.fstatSync(inFd);
      if (!pre.isFile() || pre.nlink !== 1 || pre.size !== expectedSize || expectedSize <= 0 || expectedSize > MAX_FILE_BYTES) {
        throw conflict('PUBLICATION_ROLLBACK_MISMATCH', 'backup inode/size 不符合');
      }
      outFd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
      const h = createHash('sha256');
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = 0;
      while (pos < expectedSize) {
        const n = fs.readSync(inFd, buf, 0, Math.min(buf.length, expectedSize - pos), pos);
        if (n <= 0) throw conflict('PUBLICATION_ROLLBACK_MISMATCH', 'backup 读取提前 EOF/零进度');
        h.update(buf.subarray(0, n));
        let written = 0;
        while (written < n) written += fs.writeSync(outFd, buf, written, n - written, pos + written);
        pos += n;
      }
      if (fs.readSync(inFd, buf, 0, 1, expectedSize) > 0) throw conflict('PUBLICATION_ROLLBACK_MISMATCH', 'backup 读取期间增长');
      const post = fs.fstatSync(inFd);
      if (!post.isFile() || post.nlink !== 1 || post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) {
        throw conflict('PUBLICATION_ROLLBACK_MISMATCH', 'backup inode 变化');
      }
      if (h.digest('hex') !== expectedSha) throw conflict('PUBLICATION_ROLLBACK_MISMATCH', 'backup hash 不符合');
      fs.fsyncSync(outFd);
      fs.closeSync(outFd); outFd = null;
      fs.renameSync(tmp, liveJar);
      moved = true;
      fsyncPath(liveJar);
      fsyncPath(path.dirname(liveJar));
      fsyncPath(path.dirname(backupJar));
      const check = hashFile(liveJar, { expectedSize, code: 'PUBLICATION_ROLLBACK_MISMATCH' });
      if (check.sha256 !== expectedSha) throw conflict('PUBLICATION_ROLLBACK_MISMATCH', 'live 恢复校验失败');
      return true;
    } finally {
      if (inFd !== null) { try { fs.closeSync(inFd); } catch { /* ignore */ } }
      if (outFd !== null) { try { fs.closeSync(outFd); } catch { /* ignore */ } }
      if (moved) { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
      // If not moved, retain .restore-* orphan intentionally for recovery/audit.
    }
  }

  async execute({ migrationId, lockToken }) {
    if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');

    const verified = await this.verifier.verify({ migrationId, lockToken });
    this.verifier.assertFresh(verified, { migrationId, lockToken });
    this.#fault('after_verify');

    const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
    const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!migration || migration.state !== 'prepared' || !txn || txn.phase !== 'backup_ready') {
      throw conflict('MIGRATION_NOT_BACKUP_READY', '必须 prepared + backup_ready');
    }
    // Honest fail-closed barrier: this executor only swaps server/server.jar and
    // never moves the world tree. A world-bearing migration that changes core or
    // game version needs a whole-world transaction model, which does not exist
    // yet. Do not silently publish it as a JAR-only switch.
    const instanceForWorld = this.instances.get(migration.instance_id);
    if (!instanceForWorld || instanceForWorld.deletedAtMs != null) {
      throw conflict('INSTANCE_NOT_FOUND', '实例不存在');
    }
    const targetChange = migration.from_core !== migration.to_core || migration.from_mc_version !== migration.to_mc_version;
    if (targetChange) {
      const ev = worldEvidence(this.db, instanceForWorld.rootDir, migration.instance_id);
      // Candidate scratch worlds are also evidence (non-empty world only there).
      try {
        const candidateRoot = path.join(this.dataDir, 'migration-staging', migrationId);
        const st = fs.lstatSync(candidateRoot);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          const c = worldEvidence(this.db, candidateRoot, migration.instance_id);
          if (c.found) { ev.found = true; ev.sources.push('candidate_world'); }
          if (c.unknown) { ev.unknown = true; ev.sources.push('candidate_world_unsafe'); }
        } else { ev.unknown = true; ev.sources.push('candidate_root_unsafe'); }
      } catch (e) {
        if (e.code !== 'ENOENT') { ev.unknown = true; ev.sources.push('candidate_root_unsafe'); }
      }
      if (ev.found || ev.unknown) {
        throw ERRORS.CONFLICT('JAR-only publication cannot migrate a world-bearing/unknown core/version change; whole-world transaction model required', {
          code: 'PUBLICATION_WORLD_TRANSACTION_REQUIRED',
          findings: [ev.found ? 'WORLD_BEARING' : 'WORLD_INVENTORY_UNKNOWN', 'CORE_OR_VERSION_CHANGE', 'WHOLE_WORLD_TRANSACTION_MODEL_MISSING'],
        });
      }
    }
    let manifest;
    try { manifest = JSON.parse(txn.backup_manifest_json); } catch { throw conflict('PUBLICATION_INTENT_INVALID', 'manifest 不可解析'); }
    if (!manifest || manifest.backupId !== migrationId || manifest.candidateSha256 !== txn.candidate_jar_sha256
      || manifest.oldJarSha256 !== this.receipts.getActive(migration.instance_id)?.artifactSha256) {
      throw conflict('PUBLICATION_INTENT_INVALID', 'manifest 与当前 receipt/candidate 不一致');
    }
    const oldReceipt = this.receipts.getActive(migration.instance_id);
    if (!oldReceipt) throw conflict('OLD_RECEIPT_MISSING', '缺少旧 receipt');
    const instanceRoot = canonicalDir(path.join(this.dataDir, 'instances', migration.instance_id), 'LIVE_PATH_UNSAFE');
    const liveJar = path.join(instanceRoot, 'server', 'server.jar');
    const backupRoot = canonicalDir(path.join(this.dataDir, 'migration-backup'), 'BACKUP_PATH_UNSAFE');
    const backupDir = canonicalDir(path.join(backupRoot, migrationId), 'BACKUP_PATH_UNSAFE');
    const backupJar = path.join(backupDir, 'server', 'server.jar');
    const candidateRoot = canonicalDir(path.join(this.dataDir, 'migration-staging', migrationId), 'CANDIDATE_PATH_UNSAFE');
    const candidateJar = path.join(candidateRoot, 'server', 'server.jar');
    safeParentDir(liveJar, 'LIVE_PATH_UNSAFE');
    assertManagerPath(liveJar, instanceRoot, 'LIVE_PATH_UNSAFE');
    const live = hashFile(liveJar, { expectedSize: manifest.oldJarSize, code: 'LIVE_JAR_MISMATCH' });
    if (live.sha256 !== manifest.oldJarSha256 || live.size !== manifest.oldJarSize) throw conflict('LIVE_JAR_MISMATCH', 'live 旧 JAR 与 manifest 不一致');
    safeParentDir(backupJar, 'BACKUP_PATH_UNSAFE');
    assertManagerPath(backupJar, backupRoot, 'BACKUP_PATH_UNSAFE');
    const backup = hashFile(backupJar, { expectedSize: manifest.oldJarSize, code: 'BACKUP_JAR_MISMATCH' });
    if (backup.sha256 !== manifest.oldJarSha256 || backup.size !== manifest.oldJarSize) throw conflict('BACKUP_JAR_MISMATCH', 'backup 旧 JAR 与 manifest 不一致');
    safeParentDir(candidateJar, 'CANDIDATE_PATH_UNSAFE');
    assertManagerPath(candidateJar, candidateRoot, 'CANDIDATE_PATH_UNSAFE');
    const candidate = hashFile(candidateJar, { expectedSize: manifest.candidateSize, code: 'CANDIDATE_MISMATCH' });
    if (candidate.sha256 !== manifest.candidateSha256 || candidate.size !== manifest.candidateSize) throw conflict('CANDIDATE_MISMATCH', 'candidate 与 manifest 不一致');

    // Independent lifecycle/idempotence check: exactly this migration prepared,
    // no ACTIVE switched row, and active receipt must match live old JAR.
    const activeRows = this.db.prepare("SELECT id,state FROM instance_migration WHERE instance_id=? AND state IN ('prepared','switched')").all(migration.instance_id);
    if (activeRows.length !== 1 || activeRows[0].id !== migrationId || activeRows[0].state !== 'prepared') {
      throw conflict('ACTIVE_MIGRATION_PRESENT', '存在未闭合/非本迁移 prepared/switched 状态');
    }
    if (!oldReceipt || oldReceipt.id !== txn.old_receipt_id || live.sha256 !== oldReceipt.artifactSha256 || live.size !== oldReceipt.artifactSize) {
      throw conflict('ACTIVE_RECEIPT_LIVE_MISMATCH', 'active receipt 与 live 旧 JAR 不一致');
    }

    // Explicit preflight of the existing atomic DB helper's requirements BEFORE
    // intent/precommit/swap. Incompatible evidence returns a named finding and
    // leaves live/DB untouched.
    const attestation = txn.trial_attestation_id
      ? this.db.prepare('SELECT * FROM instance_migration_trial_attestation WHERE id=?').get(txn.trial_attestation_id)
      : null;
    const instanceNow = this.instances.get(migration.instance_id);
    const preflight = [];
    if (!attestation || attestation.ready_kind !== 'mc-ready') preflight.push('TRIAL_NOT_MC_READY');
    if (attestation && (attestation.artifact_sha256 !== txn.artifact_sha256 || attestation.candidate_jar_sha256 !== candidate.sha256)) preflight.push('ATTESTATION_ARTIFACT_MISMATCH');
    if (!txn.java_runtime_id || !txn.java_snapshot_json) preflight.push('RUNTIME_NOT_CONFIGURED');
    if (txn.target_core !== migration.to_core || txn.target_version !== migration.to_mc_version) preflight.push('TARGET_MISMATCH');
    if (!instanceNow || instanceNow.state !== 'stopped' || instanceNow.deletedAtMs != null
      || instanceNow.core !== migration.from_core || instanceNow.mcVersion !== migration.from_mc_version) preflight.push('INSTANCE_NOT_READY');
    if (txn.operation_id !== null && typeof txn.operation_id !== 'string') preflight.push('OPERATION_ID_INVALID');
    if (txn.old_receipt_id !== oldReceipt.id) preflight.push('OLD_RECEIPT_ID_MISMATCH');
    if (txn.old_receipt_id !== manifest.oldReceiptId) preflight.push('OLD_RECEIPT_MANIFEST_MISMATCH');
    if (oldReceipt.artifactPathRelative !== 'server/server.jar'
      || !/^[0-9a-f]{64}$/.test(String(oldReceipt.artifactSha256 ?? ''))
      || !Number.isInteger(oldReceipt.artifactSize) || oldReceipt.artifactSize <= 0
      || oldReceipt.gameVersion !== migration.from_mc_version) preflight.push('OLD_RECEIPT_INVALID');
    if (preflight.length > 0) {
      throw ERRORS.CONFLICT('现有原子 receipt DB helper 条件不兼容；拒绝写入/切换', {
        code: 'PUBLICATION_COMMIT_INCOMPATIBLE',
        findings: preflight,
      });
    }

    const intentRoot = this.#intentRootSafe();
    const intentPath = path.join(intentRoot, `${migrationId}.json`);
    const nonce = uuidv7(this.now());
    const intent = {
      schemaVersion: 1, migrationId, instanceId: migration.instance_id,
      from: { core: migration.from_core, version: migration.from_mc_version, receiptId: oldReceipt.id, oldJarSha256: live.sha256, oldJarSize: live.size },
      to: { core: migration.to_core, version: migration.to_mc_version, candidateSha256: candidate.sha256, candidateSize: candidate.size },
      backupManifestSha256: manifest.manifestSha256,
      liveJarSha256Before: live.sha256,
      commitNonce: nonce,
      createdAtMs: this.now(),
    };
    let intentCreated = false;
    try {
      fs.writeFileSync(intentPath, JSON.stringify(intent, null, 2) + '\n', { mode: 0o444, flag: 'wx' });
      intentCreated = true;
      fs.chmodSync(intentPath, 0o444);
      fsyncPath(intentPath);
      fsyncPath(intentRoot);
    } catch (e) {
      if (e.code === 'EEXIST') throw conflict('PUBLICATION_INTENT_EXISTS', 'intent 已存在，拒绝覆盖');
      throw conflict('PUBLICATION_INTENT_WRITE_FAILED', 'intent 写入失败');
    }
    this.#fault('after_intent');

    // Precommit DB phase change: this is not the atomic receipt swap; it marks
    // intent so a crash is fail-closed (promoted is recovery_required to start).
    const promoted = this.db.prepare(`UPDATE instance_migration_txn
      SET phase='promoted', commit_nonce=?, updated_at_ms=? WHERE migration_id=? AND phase='backup_ready'`).run(nonce, this.now(), migrationId);
    if (promoted.changes !== 1) throw conflict('PUBLICATION_PRECOMMIT_CAS_FAILED', 'journal precommit CAS 失败');
    this.#fault('after_precommit');

    let swapped = false;
    let committed = false;
    try {
      fs.renameSync(candidateJar, liveJar);
      swapped = true;
      fsyncPath(liveJar);
      fsyncPath(path.dirname(liveJar));
      fsyncPath(path.dirname(candidateJar));
      this.#fault('after_swap');
      this.commit.commit({ instanceId: migration.instance_id, migrationId, lockToken });
      committed = true;
      const after = hashFile(liveJar);
      if (after.sha256 !== candidate.sha256) throw conflict('PUBLICATION_POSTCHECK_MISMATCH', 'swap 后 live JAR 不一致');
      return { status: 'published', migrationId, instanceId: migration.instance_id, receiptId: this.receipts.getActive(migration.instance_id)?.id ?? null, commitNonce: nonce };
    } catch (error) {
      if (!swapped || committed) throw error;
      // The receipt transaction may have committed before throwing (uncertain
      // outcome). Read the journal/active receipt first; never restore on
      // evidence of a committed DB, and never restore if uncertain.
      let dbCommitted = false;
      let dbProvablyUncommitted = false;
      try {
        const txnNow = this.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
        const migNow = this.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(migrationId);
        const activeNow = this.receipts.getActive(migration.instance_id);
        dbCommitted = txnNow?.phase === 'receipt_committed' && migNow?.state === 'switched'
          && activeNow?.artifactSha256 === candidate.sha256;
        dbProvablyUncommitted = txnNow?.phase === 'promoted' && migNow?.state === 'prepared'
          && activeNow?.id === oldReceipt.id && activeNow?.artifactSha256 === live.sha256;
      } catch {
        dbCommitted = false;
        dbProvablyUncommitted = false;
      }
      if (dbCommitted) throw error;
      if (!dbProvablyUncommitted) throw conflict('PUBLICATION_LIFECYCLE_UNCERTAIN', '无法证明 DB 未提交；fail-closed，不 restore');
      try { this.locks.assertOwned(migration.instance_id, lockToken, { purpose: this.db.prepare('SELECT purpose FROM instance_operation_lock WHERE instance_id=?').get(migration.instance_id)?.purpose ?? 'core-write' }); }
      catch { throw conflict('PUBLICATION_LIFECYCLE_UNCERTAIN', 'rollback 前锁已丢失；fail-closed'); }
      try { this.#restoreOld(liveJar, backupJar, manifest.oldJarSha256, manifest.oldJarSize, this.dataDir); } catch (restoreError) {
        throw conflict('PUBLICATION_ROLLBACK_FAILED', '切换失败且旧 JAR 恢复失败；lifecycle fail-closed');
      }
      throw error;
    } finally {
      // intent is immutable evidence; never delete it here.
      void intentCreated;
    }
  }
}
