// Java runtime registry and per-instance binding (R10).
// Binding changes only affect the NEXT launch; the running binding is never
// rewritten here (task-13 owns process lifecycle).
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isUuid, uuidv7 } from '../core/ids.js';
import { ApiError, ERRORS } from '../core/errors.js';
import { assertNativeJava, assertNativeJavaBinding, buildJavaEnv, isAllowedJavaPath, javaRebindIssue, nativeJavaArch,
  nativeJavaLibraries, probeJava, resolveJavaExecutable, STRIPPED_ENV } from './java.js';
import { JavaRuntimeGc } from './java-gc.js';
import { managedLoaderSpec } from './managed-loader-spec.js';

const REQUIRED_MAJOR = [
  [/^26\.3$/, 25],
  [/^1\.21(\.|$)/, 21],
  [/^1\.20\.(5|6)(\.|$)/, 21],
  [/^1\.20(\.|$)/, 17],
  [/^1\.19(\.|$)/, 17],
  [/^1\.18(\.|$)/, 17],
  [/^1\.17(\.|$)/, 16],
  [/^1\.(1[0-6])(\.|$)/, 8],
  [/^1\.[0-9](\.|$)/, 8],
];

export function requiredJavaMajor(mcVersion) {
  for (const [re, major] of REQUIRED_MAJOR) if (re.test(mcVersion)) return major;
  return null;
}

// Shared with provisioning. Batch changes never fall back to an online lookup.
export function knownJavaRequirement(instance) {
  const loader = instance.loader ?? (['fabric', 'forge', 'neoforge'].includes(instance.core) ? instance.core : null);
  const loaderVersion = instance.loaderVersion ?? (['forge', 'neoforge'].includes(loader) ? instance.coreVersion : null);
  if (['forge', 'neoforge'].includes(loader)) {
    const requested = loaderVersion === 'latest' ? undefined : loaderVersion ?? undefined;
    const spec = managedLoaderSpec(loader, instance.mcVersion, requested);
    return { loader, loaderVersion: spec?.build ?? loaderVersion, major: spec?.javaMajor ?? null, allowOfficialLookup: false };
  }
  return { loader, loaderVersion, major: requiredJavaMajor(instance.mcVersion), allowOfficialLookup: true };
}

function bindingPreview(instance, runtime, current) {
  const required = requiredJavaMajor(instance.mcVersion);
  const compatibility = {
    requiredMajor: required,
    runtimeMajor: runtime.major,
    ok: required === null ? null : required === runtime.major,
  };
  if (compatibility.ok === false) throw ERRORS.JAVA_VERSION_MAJOR_MISMATCH(required, runtime.major);
  return {
    instanceId: instance.id,
    from: current ? { runtimeId: current.runtimeId, version: current.resolvedVersion, arch: current.resolvedArch } : null,
    to: { runtimeId: runtime.id, version: runtime.version, arch: runtime.arch },
    compatibility,
    affects: 'next-launch-only',
  };
}

function validateBatch(input) {
  const validRuntime = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/.test(id);
  const { fromRuntimeId, toRuntimeId, instanceIds, confirm, planHash } = input;
  const fields = ['fromRuntimeId', 'toRuntimeId', 'instanceIds', 'confirm'];
  if (confirm === true) fields.push('planHash');
  if (Object.keys(input).length !== fields.length || !fields.every(key => Object.hasOwn(input, key)) ||
      typeof confirm !== 'boolean' || !validRuntime(fromRuntimeId) || !validRuntime(toRuntimeId) ||
      fromRuntimeId === toRuntimeId || !Array.isArray(instanceIds) || instanceIds.length < 1 || instanceIds.length > 20 ||
      !instanceIds.every(id => isUuid(id) && id === id.toLowerCase()) || new Set(instanceIds).size !== instanceIds.length ||
      (confirm && (typeof planHash !== 'string' || !/^[a-f0-9]{64}$/.test(planHash)))) {
    throw ERRORS.BAD_REQUEST('请选择两个不同的 Java 和 1 至 20 个不同的实例，预览后再确认。');
  }
}

function staleBatch() {
  return ERRORS.CONFLICT('Java、实例或绑定已变化，请重新预览后再确认。');
}

function fileIdentity(file) {
  return file && [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

// A managed SHA identifies an archive. Pin the installed executable and the
// native libraries inspected by the launcher check, without running a JVM.
function targetIdentity(runtime, oldPaths) {
  const unavailable = () => ERRORS.CONFLICT('目标 Java 不可用，请选择已验证的本机原生 Java。');
  const host = nativeJavaArch();
  if (runtime.state !== 'active' || !Number.isSafeInteger(runtime.verifiedAtMs) || runtime.verifiedAtMs <= 0 || runtime.rosetta ||
      host === 'unknown' || runtime.arch !== host || javaRebindIssue(runtime)) throw unavailable();
  let file, libraries;
  try {
    if (resolveJavaExecutable(runtime.realPath) !== runtime.realPath ||
        (runtime.absPath !== runtime.realPath && resolveJavaExecutable(runtime.absPath) !== runtime.realPath)) throw unavailable();
    file = fs.lstatSync(runtime.realPath, { bigint: true });
    if (!file.isFile() || file.size < 1n || file.nlink !== 1n ||
        (process.platform === 'darwin' && assertNativeJava(runtime.realPath) !== host)) throw unavailable();
    libraries = nativeJavaLibraries(runtime.realPath).map(library =>
      fileIdentity(fs.statSync(library, { bigint: true, throwIfNoEntry: false })));
  } catch {
    throw unavailable();
  }
  for (const oldPath of oldPaths) {
    let old;
    try { old = fs.statSync(oldPath, { bigint: true }); }
    catch { /* A lost or inaccessible old installation is a valid source. */ }
    if (oldPath === runtime.realPath || oldPath === runtime.absPath || (old?.ino === file.ino && old.dev === file.dev)) {
      throw ERRORS.CONFLICT('请选择另一个安装目录中的 Java。');
    }
  }
  return [fileIdentity(file), ...libraries].join('|');
}

/**
 * Project the currently running JVM from the immutable process-bound path and
 * spawn-time snapshot. NEVER falls back to the current active binding: a binding
 * change affects only the next launch. Missing snapshot/runtime metadata stays
 * null; the absolute path remains authoritative.
 */
export function projectRunningJavaBinding(db, instanceId) {
  if (!db || typeof db.prepare !== 'function') return null;
  const proc = db.prepare(`SELECT bound_java_path, bound_runtime_id, bound_vendor, bound_version,
    bound_arch, bound_at_ms, started_at_ms FROM instance_process WHERE instance_id = ?`).get(instanceId);
  if (!proc) return null;
  // New rows carry an immutable launch snapshot. Legacy rows (pre-0017) only
  // have the process-bound absolute path; metadata is UNKNOWN (null) and must
  // NOT be inferred from the mutable runtime_java row or current binding.
  const hasSnapshot = proc.bound_vendor !== null || proc.bound_version !== null
    || proc.bound_arch !== null || proc.bound_runtime_id !== null;
  return {
    runtimeId: hasSnapshot ? (proc.bound_runtime_id ?? null) : null,
    absPath: proc.bound_java_path,
    vendor: hasSnapshot ? (proc.bound_vendor ?? null) : null,
    version: hasSnapshot ? (proc.bound_version ?? null) : null,
    arch: hasSnapshot ? (proc.bound_arch ?? null) : null,
    resolvedAtMs: hasSnapshot ? (proc.bound_at_ms ?? null) : null,
    fixedForProcess: true,
  };
}

export class JavaService {
  /**
   * @param {{runtimes: any, bindings: any, instances: any, audit: any, bus: any, dataDir: string}} deps
   */
  constructor({ runtimes, bindings, instances, audit, bus, dataDir, javaRoots = [] }) {
    this.runtimes = runtimes;
    this.bindings = bindings;
    this.instances = instances;
    this.audit = audit;
    this.bus = bus;
    this.dataDir = dataDir;
    this.javaRoots = javaRoots;
    this.gc = new JavaRuntimeGc({ runtimes, audit, bus, dataDir });
  }

  list() {
    return this.runtimes.list().map((runtime) => {
      const { refCount, activeRefCount, recoverable, quarantinedAtMs } = this.gc.status(runtime);
      const issue = javaRebindIssue(runtime);
      return { ...runtime, refCount, activeRefCount, recoverable, quarantinedAtMs,
        needsRebind: Boolean(issue), rebindReason: issue?.message ?? null };
    });
  }

  importRuntime(input, { requestId = null, actor = 'local-shell' } = {}) {
    if (input?.consentToProbeJava !== true) throw ERRORS.JAVA_PROBE_CONSENT_REQUIRED();
    const extraRoots = [path.join(this.dataDir, 'runtimes'), ...this.javaRoots];
    const allowedLauncher = (candidate) => {
      const resolved = resolveJavaExecutable(candidate);
      if (!isAllowedJavaPath(resolved, extraRoots)) throw ERRORS.JAVA_IMPORT_INVALID('该路径不在允许的 JDK 根目录内');
      if (isAllowedJavaPath(resolved, [path.join(this.gc.root, '.staging'), path.join(this.gc.root, '.trash')], { includeDefaults: false })) {
        throw ERRORS.JAVA_IMPORT_INVALID('暂存或已回收的 Java 无法登记');
      }
      return resolved;
    };
    const launcher = allowedLauncher(input.absPath);
    // Pin a native installation before probing. A changed system default must not move a binding.
    const systemDispatcher = process.platform === 'darwin' && launcher === '/usr/bin/java';
    const resolveDispatchedJava = (javaHome) => {
      if (!javaHome || !path.isAbsolute(javaHome)) throw ERRORS.JAVA_PROBE_FAILED('系统 Java 未报告 JDK 根目录');
      const selected = allowedLauncher(path.join(javaHome, 'bin', 'java'));
      if (selected === launcher) throw ERRORS.JAVA_PROBE_FAILED('无法固定系统 Java 对应的 JDK');
      return selected;
    };
    const probe = probeJava(launcher, systemDispatcher ? { resolveDispatchedJava } : undefined);
    const existing = this.list().find((r) => r.realPath === probe.realPath);
    if (existing?.needsRebind || (existing && (existing.arch !== probe.arch || existing.major !== probe.major))) {
      throw ERRORS.CONFLICT('这个目录的 Java 已变更。请使用实例的「自动配置 Java」，或登记另一个原生 JDK 目录。', {
        code: 'JAVA_INSTALLATION_CHANGED',
      });
    }
    if (existing) return { runtime: existing, existing: true };

    const now = Date.now();
    const runtime = {
      id: uuidv7(now),
      kind: 'user',
      vendor: probe.vendor,
      version: probe.version,
      major: probe.major,
      arch: probe.arch,
      binaryArch: probe.binaryArch,
      rosetta: probe.rosetta,
      warnings: probe.warnings,
      absPath: probe.absPath,
      realPath: probe.realPath,
      sourceUrl: null,
      sourceKind: 'manual_import',
      sha256: null,
      verifiedAtMs: probe.probedAtMs,
      state: 'active',
      pinnedByUser: input.pinnedByUser === true,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.runtimes.insert(runtime);
    this.audit.append({
      actor,
      action: 'runtime.import',
      detail: { runtimeId: runtime.id, absPath: probe.absPath, version: probe.version, arch: probe.arch },
      requestId,
    });
    this.bus.publish('runtime.imported', { runtimeId: runtime.id, version: runtime.version, arch: runtime.arch });
    return { runtime, existing: false };
  }

  instanceReferences(id) {
    return this.gc.instanceReferences(this.gc.runtime(id));
  }

  deletePreflight(id) {
    return this.gc.status(this.gc.runtime(id), true);
  }

  remove(id, { requestId = null, actor = 'local-shell' } = {}) {
    return this.gc.remove(id, { requestId, actor });
  }

  restore(id, { requestId = null, actor = 'local-shell' } = {}) {
    return this.gc.restore(id, { requestId, actor });
  }

  bindingFor(instanceId) {
    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    const binding = this.bindings.activeForInstance(instanceId);
    const runtime = binding ? this.runtimes.get(binding.runtimeId) : null;
    return {
      instanceId,
      javaBinding: binding
        ? {
            id: binding.id,
            runtimeId: binding.runtimeId,
            absPath: binding.resolvedAbsPath,
            vendor: binding.resolvedVendor,
            version: binding.resolvedVersion,
            arch: binding.resolvedArch,
            source: runtime?.sourceKind ?? null,
            sha256: runtime?.sha256 ?? null,
            verified: runtime?.verifiedAtMs != null,
            resolvedAtMs: binding.resolvedAtMs,
          }
        : null,
      javaBindingRunning: projectRunningJavaBinding(this.instances.db, instanceId),
      effectiveLaunchPlan: binding?.launchPlanJson ? JSON.parse(binding.launchPlanJson) : null,
      compatibleRuntimes: this.list().filter(runtime => runtime.state === 'active' && !runtime.needsRebind),
    };
  }

  setBinding(instanceId, input, { requestId = null, actor = 'local-shell', withinTransaction = false } = {}) {
    if (input.confirm !== true || withinTransaction) return this.writeBinding(instanceId, input, { requestId, actor });
    const db = this.instances.db;
    db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      result = this.writeBinding(instanceId, input, { requestId, actor });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    this.publishBinding(instanceId, result.binding);
    return result;
  }

  writeBinding(instanceId, input, { requestId, actor }) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
    const runtimeId = typeof input.runtimeId === 'string' ? input.runtimeId : null;
    const runtime = runtimeId ? this.runtimes.get(runtimeId) : null;
    if (runtime?.state !== 'active') throw ERRORS.JAVA_RUNTIME_NOT_FOUND();
    assertNativeJavaBinding(runtime);
    const preview = bindingPreview(instance, runtime, this.bindings.activeForInstance(instanceId));
    if (input.confirm !== true) return { applied: false, preview };
    this.#saveBinding(instance, runtime, preview, { requestId, actor });
    return { applied: true, preview, binding: this.bindingFor(instanceId).javaBinding };
  }

  #saveBinding(instance, runtime, preview, { requestId, actor }) {
    const instanceId = instance.id;
    const now = Date.now();
    const plan = this.launchPlan(runtime, instance);
    this.bindings.retireActive(instanceId, now);
    const binding = {
      id: uuidv7(now),
      instanceId,
      runtimeId: runtime.id,
      resolvedAbsPath: runtime.realPath,
      resolvedVendor: runtime.vendor,
      resolvedVersion: runtime.version,
      resolvedArch: runtime.arch,
      resolvedAtMs: now,
      activatedAtMs: now,
      retiredAtMs: null,
      checksum: runtime.sha256,
      launchPlanJson: JSON.stringify(plan),
    };
    this.bindings.insert(binding);
    this.instances.updateJavaBinding(instanceId, binding.id, now);
    this.audit.append({
      instanceId,
      actor,
      action: 'instance.javaBinding.set',
      detail: { from: preview.from, to: preview.to, compatibility: preview.compatibility },
      requestId,
    });
    return binding;
  }

  #batchKey;

  #reviewBatch({ fromRuntimeId, toRuntimeId, instanceIds }, sessionId) {
    const from = this.gc.runtime(fromRuntimeId);
    const to = this.gc.runtime(toRuntimeId);
    if (!Number.isSafeInteger(from.major) || from.major <= 0 || from.major !== to.major) {
      throw ERRORS.CONFLICT('只能批量更换为同一主版本的 Java。');
    }
    if (this.gc.entry(to.id)) throw ERRORS.CONFLICT('请先恢复目标 Java。');
    const oldPaths = new Set([from.realPath, from.absPath]);
    // The process lifetime lock does not prevent a next-launch change. An
    // in-flight mutation does. BEGIN IMMEDIATE excludes new lock acquisitions.
    const status = this.instances.db.prepare(
      'SELECT EXISTS(SELECT 1 FROM instance_process WHERE instance_id=?) AS running, ' +
      'EXISTS(SELECT 1 FROM instance_operation_lock WHERE instance_id=?) AS busy');
    const rows = instanceIds.map(instanceId => {
      const instance = this.instances.get(instanceId);
      if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
      const current = this.bindings.activeForInstance(instanceId);
      if (current?.runtimeId !== from.id || instance.javaBindingId !== current.id) {
        throw ERRORS.CONFLICT('所选实例的下次启动配置未绑定这份 Java，请刷新引用列表。');
      }
      const { running, busy } = status.get(instanceId, instanceId);
      if (busy) throw ERRORS.CONFLICT('所选实例有操作正在进行，请稍后重新预览。');
      const preview = bindingPreview(instance, to, current);
      if (!preview.compatibility.ok || !/^\d+\.\d+(\.\d+)?$/.test(instance.mcVersion) ||
          knownJavaRequirement(instance).major !== to.major) {
        throw ERRORS.CONFLICT('无法确认所有实例与目标 Java 兼容，请单独核对版本。');
      }
      oldPaths.add(current.resolvedAbsPath);
      return { instance, current, preview, running: Boolean(running) };
    });
    const file = targetIdentity(to, oldPaths);
    const planHash = createHmac('sha256', this.#batchKey ??= randomBytes(32))
      .update(JSON.stringify([sessionId, from, to, file, rows])).digest('hex');
    const items = rows.map(({ instance, running }) => ({
      instanceId: instance.id, name: instance.name, mcVersion: instance.mcVersion, running,
    }));
    return { to, oldPaths, file, rows, result: { planHash, fromRuntimeId, toRuntimeId, items } };
  }

  rebindMany(input, { requestId = null, actor = 'local-shell', sessionId } = {}) {
    validateBatch(input);
    const db = this.instances.db;
    const applied = input.confirm;
    const saved = [];
    let result;
    if (db.isTransaction) throw staleBatch();
    try {
      db.exec(applied ? 'BEGIN IMMEDIATE' : 'BEGIN');
      const review = this.#reviewBatch(input, sessionId);
      result = review.result;
      if (applied) {
        if (result.planHash !== input.planHash) throw staleBatch();
        for (const { instance, preview } of review.rows) {
          saved.push(this.#saveBinding(instance, review.to, preview, { requestId, actor }));
        }
        for (const binding of saved) {
          if (this.instances.get(binding.instanceId)?.javaBindingId !== binding.id ||
              this.bindings.activeForInstance(binding.instanceId)?.id !== binding.id) throw staleBatch();
        }
        if (targetIdentity(review.to, review.oldPaths) !== review.file) throw staleBatch();
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      // Keep SQLite BUSY, LOCKED and CONSTRAINT diagnostics off the wire.
      if (error.code === 'ERR_SQLITE_ERROR' && [5, 6, 19].includes(error.errcode & 255)) throw staleBatch();
      if (!applied) throw error;
      if (error instanceof ApiError) throw staleBatch();
      throw ERRORS.INTERNAL('批量换绑未完成，未更改实例配置。请重新预览。');
    }
    for (const binding of saved) this.publishBinding(binding.instanceId, binding);
    return { applied, ...result };
  }

  publishBinding(instanceId, binding) {
    this.bus.publish('instance.javaBinding.changed', { instanceId, bindingId: binding.id, runtimeId: binding.runtimeId }, { instanceId });
  }

  launchPlan(runtime, instance) {
    const envPolicy = { inherited: ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'], stripped: [...STRIPPED_ENV] };
    return {
      runtimeId: runtime.id,
      absPath: runtime.realPath,
      vendor: runtime.vendor,
      version: runtime.version,
      arch: runtime.arch,
      cwd: path.join(this.dataDir, 'instances', instance.id),
      argv: null, // resolved at start by task-13 (jar/flags), never fabricated here
      envPolicy,
      env: buildJavaEnv(process.env, { instanceRoot: path.join(this.dataDir, 'instances', instance.id) }),
      tmpDir: path.join(this.dataDir, 'instances', instance.id, 'tmp'),
      crashDumpPath: path.join(this.dataDir, 'instances', instance.id, 'logs', 'hs_err_pid%p.log'),
      resolvedAtMs: Date.now(),
    };
  }
}
