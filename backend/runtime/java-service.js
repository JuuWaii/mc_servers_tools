// Java runtime registry and per-instance binding (R10).
// Binding changes only affect the NEXT launch; the running binding is never
// rewritten here (task-13 owns process lifecycle).
import path from 'node:path';
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';
import { buildJavaEnv, isAllowedJavaPath, probeJava, resolveJavaExecutable, STRIPPED_ENV } from './java.js';
import { JavaRuntimeGc } from './java-gc.js';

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

function needsSystemRebind(runtime) {
  return process.platform === 'darwin' && runtime?.realPath === '/usr/bin/java';
}

function isBindable(runtime) {
  return runtime?.state === 'active' && !needsSystemRebind(runtime);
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
      return { ...runtime, refCount, activeRefCount, recoverable, quarantinedAtMs, needsRebind: needsSystemRebind(runtime) };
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
    // macOS /usr/bin/java dispatches to the current default JDK. Persist the
    // selected installation so changing the system default cannot move a binding.
    const systemDispatcher = process.platform === 'darwin' && launcher === '/usr/bin/java';
    const resolveDispatchedJava = (javaHome) => {
      if (!javaHome || !path.isAbsolute(javaHome)) throw ERRORS.JAVA_PROBE_FAILED('系统 Java 未报告 JDK 根目录');
      const selected = allowedLauncher(path.join(javaHome, 'bin', 'java'));
      if (selected === launcher) throw ERRORS.JAVA_PROBE_FAILED('无法固定系统 Java 对应的 JDK');
      return selected;
    };
    const probe = probeJava(launcher, systemDispatcher ? { resolveDispatchedJava } : undefined);
    const existing = this.list().find((r) => r.realPath === probe.realPath);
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
      compatibleRuntimes: this.list().filter(isBindable),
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
    if (needsSystemRebind(runtime)) {
      throw ERRORS.CONFLICT('旧 Java 绑定使用可变的系统入口，请重新登记系统 Java 并重新绑定实例', {
        code: 'JAVA_SYSTEM_BINDING_REQUIRES_REBIND',
      });
    }
    if (!isBindable(runtime)) throw ERRORS.JAVA_RUNTIME_NOT_FOUND();
    const required = requiredJavaMajor(instance.mcVersion);
    const compatibility = {
      requiredMajor: required,
      runtimeMajor: runtime.major,
      ok: required === null ? null : required === runtime.major,
    };
    if (compatibility.ok === false) throw ERRORS.JAVA_VERSION_MAJOR_MISMATCH(required, runtime.major);

    const current = this.bindings.activeForInstance(instanceId);
    const preview = {
      instanceId,
      from: current ? { runtimeId: current.runtimeId, version: current.resolvedVersion, arch: current.resolvedArch } : null,
      to: { runtimeId: runtime.id, version: runtime.version, arch: runtime.arch },
      compatibility,
      affects: 'next-launch-only',
    };
    if (input.confirm !== true) return { applied: false, preview };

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
      detail: { from: preview.from, to: preview.to, compatibility },
      requestId,
    });
    return { applied: true, preview, binding: this.bindingFor(instanceId).javaBinding };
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
