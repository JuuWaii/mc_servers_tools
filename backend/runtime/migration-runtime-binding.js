// Round45 private producer: candidate_ready -> runtime binding proof. It selects
// the exact current live Java binding/runtime itself, freezes a deterministic
// snapshot into the migration journal under the live core-write lock, and never
// accepts caller-supplied snapshot/runtime/path fields. No HTTP, no launch, no
// receipt/world/instance mutation.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { requiredJavaMajor } from './java-service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_EXECUTABLE_BYTES = 32 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

export class MigrationRuntimeBinding {
  constructor({ db, instances, bindings, runtimes, locks, now = Date.now } = {}) {
    if (!db || !instances || !bindings || !runtimes || !locks) throw ERRORS.LOCK_UNAVAILABLE();
    if (typeof locks.assertOwned !== 'function') throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.bindings = bindings;
    this.runtimes = runtimes;
    this.locks = locks;
    this.now = now;
  }

  #hashExecutable(file, runtimeSha) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const pre = fs.fstatSync(fd);
      if (!pre.isFile() || pre.nlink !== 1 || pre.size <= 0 || pre.size > MAX_EXECUTABLE_BYTES) {
        throw conflict('RUNTIME_EXECUTABLE_UNSAFE', 'Java executable 必须是 regular single-link 且 ≤32MiB');
      }
      const h = createHash('sha256');
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = 0;
      while (pos < pre.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, pre.size - pos), pos);
        if (n <= 0) throw conflict('RUNTIME_EXECUTABLE_CHANGED', 'Java executable 读取提前 EOF');
        h.update(buf.subarray(0, n));
        pos += n;
      }
      if (fs.readSync(fd, buf, 0, 1, pre.size) > 0) throw conflict('RUNTIME_EXECUTABLE_CHANGED', 'Java executable 读取期间增长');
      const post = fs.fstatSync(fd);
      if (!post.isFile() || post.nlink !== 1 || post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size ||
          post.mtimeMs !== pre.mtimeMs || post.ctimeMs !== pre.ctimeMs) {
        throw conflict('RUNTIME_EXECUTABLE_CHANGED', 'Java 启动器在读取期间发生变化');
      }
      const actual = h.digest('hex');
      if (runtimeSha !== null && runtimeSha !== undefined) {
        if (!SHA_RE.test(String(runtimeSha)) || String(runtimeSha) !== actual) {
          throw conflict('RUNTIME_EXECUTABLE_SHA_MISMATCH', 'runtime registry sha 与实际 executable sha 不一致');
        }
      }
      return { sha256: actual, size: pre.size, source: runtimeSha ? 'runtime-registry' : 'executable-bytes' };
    } finally { fs.closeSync(fd); }
  }

  #readRuntimeAndBinding(instanceId, migration) {
    const binding = this.bindings.activeForInstance(instanceId);
    if (!binding) throw conflict('JAVA_BINDING_REQUIRED', '实例缺少 active Java binding');
    const runtime = this.runtimes.get(binding.runtimeId);
    if (!runtime || runtime.state !== 'active') throw conflict('RUNTIME_NOT_ACTIVE', '绑定 runtime 不存在或非 active');
    if (binding.resolvedAbsPath !== runtime.absPath || binding.resolvedAbsPath !== runtime.realPath
      || binding.resolvedVendor !== runtime.vendor || binding.resolvedVersion !== runtime.version
      || binding.resolvedArch !== runtime.arch) {
      throw conflict('RUNTIME_BINDING_MISMATCH', 'binding/runtime 字段不一致');
    }
    const required = requiredJavaMajor(migration.to_mc_version);
    if (!Number.isInteger(required)) throw conflict('JAVA_MAJOR_UNKNOWN', '无法确定目标版本 Java major');
    const boundMajor = runtime.major;
    if (boundMajor !== required) throw conflict('JAVA_MAJOR_MISMATCH', `目标需要 Java ${required}，绑定是 ${boundMajor}`);
    let real;
    try { real = fs.realpathSync(binding.resolvedAbsPath); } catch { throw conflict('RUNTIME_PATH_UNSAFE', 'Java 路径不可用'); }
    // Do not silently resolve a changed symlink: the binding's stored path must
    // already be canonical and equal to the runtime's canonical path.
    if (real !== binding.resolvedAbsPath || real !== runtime.absPath || real !== runtime.realPath) {
      throw conflict('RUNTIME_PATH_SYMLINK_CHANGED', 'binding/runtime Java 路径不是已冻结的 canonical 路径');
    }
    const st = fs.lstatSync(real);
    if (!st.isFile() || st.isSymbolicLink()) throw conflict('RUNTIME_PATH_UNSAFE', 'Java 路径必须是 regular 文件');
    // Managed registrations pin the downloaded archive. Migration evidence
    // separately pins the actual launcher used by trial and publication.
    if (runtime.kind === 'managed' && (!SHA_RE.test(runtime.sha256 ?? '') || binding.checksum !== runtime.sha256)) {
      throw conflict('RUNTIME_ARCHIVE_BINDING_MISMATCH', '托管 Java 归档摘要与绑定不匹配');
    }
    const executable = this.#hashExecutable(real, runtime.kind === 'managed' ? null : runtime.sha256 ?? null);
    return { binding, runtime, realPath: real, executable };
  }

  assertManagedPublicationRuntime(instanceId, targetVersion) {
    const { binding, runtime } = this.#readRuntimeAndBinding(instanceId, { to_mc_version: targetVersion });
    if (!['user', 'managed'].includes(runtime.kind) || runtime.arch !== 'arm64' || !runtime.verifiedAtMs ||
        binding.checksum !== runtime.sha256) {
      throw conflict('JAVA_PREFLIGHT_UNVERIFIED', '请先登记并绑定经过验证的 arm64 Java 21');
    }
  }

  bind({ migrationId, lockToken } = {}) {
    if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) throw ERRORS.BAD_REQUEST('migrationId 必须是精确 UUID');
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    // The producer never reads caller snapshot/runtime/path fields; enforce a
    // strict argument shape at the API boundary.
    for (const key of Object.keys(arguments[0] ?? {})) {
      if (!['migrationId', 'lockToken'].includes(key)) throw ERRORS.BAD_REQUEST(`不允许 caller 字段：${key}`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const migration = this.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(migrationId);
      if (!migration) throw conflict('MIGRATION_NOT_FOUND', '迁移不存在');
      if (migration.state !== 'prepared') throw conflict('MIGRATION_NOT_PREPARED', `migration state=${migration.state}`);
      const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
      if (!txn || txn.phase !== 'candidate_ready') throw conflict('MIGRATION_NOT_CANDIDATE_READY', `txn phase=${txn?.phase ?? 'missing'}`);
      if (txn.java_runtime_id !== null || txn.java_snapshot_json !== null) throw conflict('RUNTIME_ALREADY_BOUND', 'journal 已冻结 runtime/snapshot');
      if (txn.trial_attestation_id !== null) throw conflict('TRIAL_ALREADY_ATTESTED', '已 attest，不能改 runtime');
      const lock = this.db.prepare('SELECT instance_id,purpose,owner_token,operation_id FROM instance_operation_lock WHERE instance_id=?').get(migration.instance_id);
      if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) {
        throw conflict('RUNTIME_LOCK_PROOF_MISSING', '实例锁 proof 不匹配');
      }
      if (!lock.operation_id || lock.operation_id !== txn.operation_id) {
        throw conflict('RUNTIME_OPERATION_MISMATCH', 'lock operation_id 与 candidate journal 不一致');
      }
      this.locks.assertOwned(migration.instance_id, lockToken, { purpose: lock.purpose });
      const instance = this.instances.get(migration.instance_id);
      if (!instance || instance.deletedAtMs != null || instance.state !== 'stopped') throw conflict('INSTANCE_NOT_STOPPED', '实例必须 stopped');
      if (instance.core !== migration.from_core || instance.mcVersion !== migration.from_mc_version) throw conflict('INSTANCE_CHANGED', '实例 core/version 与迁移 from 不一致');
      if (this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(migration.instance_id).c > 0) throw conflict('INSTANCE_PROCESS_PRESENT', '实例存在进程记录');
      const { binding, runtime, realPath, executable } = this.#readRuntimeAndBinding(migration.instance_id, migration);
      const selectedAtMs = this.now();
      const snapshot = {
        schemaVersion: 1,
        runtimeId: runtime.id,
        bindingId: binding.id,
        absPath: realPath,
        vendor: runtime.vendor,
        version: runtime.version,
        arch: runtime.arch,
        runtimeSha256: executable.sha256,
        executableSize: executable.size,
        runtimeSha256Source: executable.source,
        runtimeVerifiedAtMs: runtime.verifiedAtMs ?? null,
        bindingResolvedAtMs: binding.resolvedAtMs,
        selectedAtMs,
      };
      const snapshotJson = JSON.stringify(snapshot);
      const snapshotDigest = `sha256:${createHash('sha256').update(snapshotJson).digest('hex')}`;
      const upd = this.db.prepare(`UPDATE instance_migration_txn
        SET java_runtime_id=?, java_snapshot_json=?, updated_at_ms=?
        WHERE migration_id=? AND phase='candidate_ready'
          AND java_runtime_id IS NULL AND java_snapshot_json IS NULL`).run(
        runtime.id, snapshotJson, selectedAtMs, migrationId,
      );
      if (upd.changes !== 1) throw conflict('RUNTIME_BIND_CAS_FAILED', 'journal runtime CAS 失败');
      this.db.exec('COMMIT');
      return { status: 'runtime_bound', migrationId, runtimeId: runtime.id, bindingId: binding.id, javaMajor: runtime.major, version: runtime.version, snapshotDigest };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }
}
