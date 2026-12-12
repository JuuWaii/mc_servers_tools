import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { ApiError, ERRORS } from '../core/errors.js';
import { SOURCE_CATALOG, allowedHostsFor } from '../sources/catalog.mjs';
import { downloadVerified, fetchJson, fetchText } from '../sources/http.mjs';
import { getJavaMajor } from '../sources/providers/mojang.mjs';
import { JAVA_LIBRARY_OPERATION, JAVA_PROVISION_OPERATION } from './operations.js';
import { nativeJavaArch, resolveJavaExecutable } from './java.js';
import { requiredJavaMajor } from './java-service.js';
import { managedLoaderSpec } from './managed-loader-spec.js';

const METADATA_HOSTS = ['api.adoptium.net'];
const ASSET_HOSTS = [...allowedHostsFor(['adoptium'])].filter(host => host !== METADATA_HOSTS[0]);
const API = SOURCE_CATALOG.adoptium.endpoints.api;
const SHA256 = /^[a-f0-9]{64}$/i;
const GIB = 1024 * 1024 * 1024;
const MAX_PACKAGE_BYTES = GIB / 2;
const METADATA_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 24;
const MAX_STALLED_ATTEMPTS = 3;
const MIN_ADVANCE = 1024 * 1024;

// Only a new, reusable prefix earns another block of retries. A server that
// ignores Range and repeatedly sends the same bytes cannot reset this budget.
export class JavaDownloadBudget {
  attempt = 1;
  #creditedBytes = 0;
  #stalled = 0;

  nextDelay(prefixBytes) {
    if (this.attempt >= MAX_ATTEMPTS) return null;
    if (prefixBytes >= this.#creditedBytes + MIN_ADVANCE) {
      this.#creditedBytes = prefixBytes;
      this.#stalled = 0;
    } else if (++this.#stalled >= MAX_STALLED_ATTEMPTS) {
      return null;
    }
    this.attempt++;
    return 250 * Math.max(1, this.#stalled);
  }
}

const TRANSIENT = new Set(['NETWORK_ERROR', 'DNS_FAILED', 'ECONNRESET', 'EPIPE', 'ENETUNREACH',
  'EHOSTUNREACH', 'ECONNREFUSED', 'ERR_STREAM_PREMATURE_CLOSE', 'EAI_AGAIN', 'ETIMEDOUT', 'TIMEOUT']);

function transient(error) {
  const status = error.detail?.status;
  return TRANSIENT.has(error.code) || (error.code === 'HTTP_ERROR' && (status === 408 || status === 429 || status >= 500));
}

// Never persist the transport error text or a signed redirect URL in a task.
function publicFailure(error, signal, fallback = null) {
  if (signal?.aborted) {
    if (signal.reason?.name !== 'TimeoutError') return provisionError('CANCELLED', 'Java 下载已取消。');
    error = signal.reason;
  }
  if (error instanceof ApiError) return error;
  if (['ENOSPC', 'EDQUOT'].includes(error.code)) {
    return provisionError('JAVA_DISK_FULL', '磁盘空间不足。请释放空间后重试 Java 安装。', 507);
  }
  if (['TIMEOUT', 'ETIMEDOUT'].includes(error.code) || error.name === 'TimeoutError') {
    return provisionError('JAVA_DOWNLOAD_TIMEOUT', '等待 Java 下载响应或数据超时。请检查网络后重试。', 504);
  }
  if (['HASH_MISMATCH', 'SIZE_MISMATCH', 'RESPONSE_TOO_LARGE', 'RANGE_INVALID'].includes(error.code)) {
    return provisionError('JAVA_ADOPTIUM_CHECKSUM_MISMATCH', 'Java 发行包大小或 SHA-256 校验失败，已丢弃下载文件。', 502);
  }
  if (transient(error) || error.code === 'HTTP_ERROR') {
    return provisionError('JAVA_DOWNLOAD_NETWORK', '无法连接官方 Java 下载服务或下载已中断。请检查网络后重试。', 502);
  }
  return fallback ?? provisionError('JAVA_PROVISION_FAILED', '无法完成 Java 安装。请检查安装目录和权限后重试。', 502);
}
const ARCHITECTURES = { arm64: 'aarch64', x86_64: 'x64' };
const LIBRARY_MAJORS = [8, 11, 17, 21, 25];

function provisionError(code, message, status = 409) {
  return new ApiError(code, message, { status });
}

function validAssetUrl(raw, major, release, fileName) {
  try {
    const url = new URL(raw);
    if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return false;
    const expected = `/adoptium/temurin${major}-binaries/releases/download/${release}/${fileName}`;
    return decodeURIComponent(url.pathname) === expected;
  } catch {
    return false;
  }
}

function parseAsset(entry, major, upstreamArch) {
  const binary = entry?.binary;
  const archive = binary?.package;
  const release = entry?.release_name;
  const version = entry?.version?.openjdk_version;
  const fileName = archive?.name;
  if (entry?.vendor !== 'eclipse' || entry.version?.major !== major ||
      !/^jdk-?[0-9][a-z0-9.+_-]{0,79}$/i.test(release ?? '') ||
      !/^[0-9][a-z0-9.+_-]{0,79}$/i.test(version ?? '') ||
      binary?.architecture !== upstreamArch || binary.os !== 'mac' || binary.image_type !== 'jdk' ||
      binary.jvm_impl !== 'hotspot' || binary.heap_size !== 'normal' || binary.project !== 'jdk' ||
      typeof fileName !== 'string' || !/^[a-z0-9._+-]{1,180}\.tar\.gz$/i.test(fileName) ||
      !SHA256.test(archive?.checksum ?? '') || !Number.isSafeInteger(archive?.size) ||
      archive.size < 1 || archive.size > MAX_PACKAGE_BYTES ||
      !validAssetUrl(archive.link, major, release, fileName) ||
      !validAssetUrl(archive.checksum_link, major, release, `${fileName}.sha256.txt`)) return null;
  return { version, fileName, url: archive.link, checksumUrl: archive.checksum_link,
    sha256: archive.checksum.toLowerCase(), size: archive.size };
}

async function discover(major, architecture, signal, transport) {
  const query = new URLSearchParams({ architecture: ARCHITECTURES[architecture], image_type: 'jdk', os: 'mac', vendor: 'eclipse' });
  let entries;
  try {
    ({ json: entries } = await fetchJson(`${API}/assets/latest/${major}/hotspot?${query}`, {
      ...transport, allowedHosts: METADATA_HOSTS, maxBytes: 256 * 1024, signal,
    }));
  } catch (error) {
    if (error.detail?.status === 404) entries = [];
    else throw error;
  }
  if (Array.isArray(entries) && entries.length === 0) {
    throw provisionError('JAVA_ADOPTIUM_UNAVAILABLE', 'Adoptium 暂无此 macOS 架构的 Java 发行包。');
  }
  const asset = Array.isArray(entries) && entries.length === 1 ? parseAsset(entries[0], major, ARCHITECTURES[architecture]) : null;
  if (!asset) throw provisionError('JAVA_ADOPTIUM_METADATA_INVALID', '无法核验 Adoptium 发行包元数据。', 502);
  const { text } = await fetchText(asset.checksumUrl, { ...transport, allowedHosts: ASSET_HOSTS, maxBytes: 2048, signal });
  const match = /^([a-f0-9]{64})(?:[ \t]+\*?([a-z0-9._+-]+))?$/i.exec(text);
  if (match?.[1].toLowerCase() !== asset.sha256 || (match[2] && match[2] !== asset.fileName)) {
    throw provisionError('JAVA_ADOPTIUM_CHECKSUM_MISMATCH', 'Adoptium 元数据与发行包校验文件不一致。', 502);
  }
  return asset;
}

function knownRequirement(instance) {
  const loader = instance.loader ?? (['fabric', 'forge', 'neoforge'].includes(instance.core) ? instance.core : null);
  const loaderVersion = instance.loaderVersion ?? (['forge', 'neoforge'].includes(loader) ? instance.coreVersion : null);
  if (['forge', 'neoforge'].includes(loader)) {
    const requested = loaderVersion === 'latest' ? undefined : loaderVersion ?? undefined;
    const spec = managedLoaderSpec(loader, instance.mcVersion, requested);
    return { loader, loaderVersion: spec?.build ?? loaderVersion, major: spec?.javaMajor ?? null, allowOfficialLookup: false };
  }
  return { loader, loaderVersion, major: requiredJavaMajor(instance.mcVersion), allowOfficialLookup: true };
}

function sameBuild(probe, asset, plan) {
  const build = value => value.replace(/-LTS$/i, '');
  return probe.vendor === 'Eclipse Adoptium' && probe.major === plan.requiredMajor &&
    probe.arch === plan.architecture && probe.binaryArch === plan.architecture && build(probe.version) === build(asset.version);
}

export class JavaProvisioner {
  constructor({ javaService, javaInstaller, operations, locks, platform = process.platform,
    architecture = nativeJavaArch(), transport = {}, idleTimeoutMs = IDLE_TIMEOUT_MS }) {
    this.java = javaService;
    this.installer = javaInstaller;
    this.operations = operations;
    this.locks = locks;
    this.platform = platform;
    this.architecture = architecture;
    this.transport = transport;
    this.idleTimeoutMs = idleTimeoutMs;
    this.active = new Map();
    this.closing = false;
    this.libraryActive = null;
    this.downloadRoot = path.join(javaInstaller.root, 'downloads', '.adoptium');
  }

  plan(instanceId) {
    const instance = this.java.instances.get(instanceId);
    if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
    const { loader, loaderVersion, major, allowOfficialLookup } = knownRequirement(instance);
    const bindingId = this.java.bindings.activeForInstance(instanceId)?.id ?? null;
    const revision = createHash('sha256').update(JSON.stringify([
      instanceId, instance.mcVersion, instance.core, instance.coreVersion, instance.loader,
      instance.loaderVersion, instance.rootDir, instance.javaBindingId, bindingId,
    ])).digest('hex');
    const architecture = Object.hasOwn(ARCHITECTURES, this.architecture) ? this.architecture : null;
    let reason = null;
    if (this.platform !== 'darwin' || !architecture) reason = 'unsupported_platform';
    else if (major === null && !allowOfficialLookup) reason = 'unknown_requirement';
    return {
      instanceId, gameVersion: instance.mcVersion, core: instance.core, loader, loaderVersion,
      requiredMajor: major, architecture, revision, available: reason === null, reason,
      activeOperationId: this.active.get(instanceId)?.id ?? null,
    };
  }

  assertCurrent(plan) {
    if (this.plan(plan.instanceId).revision !== plan.revision) {
      throw provisionError('JAVA_PROVISION_TARGET_CHANGED', '实例版本或 Java 绑定已变化，请重新确认。', 412);
    }
  }

  start(instanceId, input, { requestId = null, actor = 'local-shell' } = {}) {
    if (!input || Object.keys(input).sort().join(',') !== 'confirm,revision' ||
        input.confirm !== true || typeof input.revision !== 'string' || !SHA256.test(input.revision)) {
      throw ERRORS.BAD_REQUEST('请先检查 Java 需求，再确认本次下载和绑定。');
    }
    if (this.closing) throw provisionError('JAVA_PROVISION_SHUTDOWN', '管理器正在关闭。');
    const plan = this.plan(instanceId);
    if (!plan.available) throw provisionError('JAVA_PROVISION_UNSUPPORTED', '无法为此平台或实例版本确定官方 Java 运行时。');
    if (plan.revision !== input.revision) throw provisionError('JAVA_PROVISION_TARGET_CHANGED', '实例版本或 Java 绑定已变化，请重新确认。', 412);
    if (this.active.has(instanceId)) throw provisionError('JAVA_PROVISION_BUSY', '此实例已有 Java 配置任务。');

    const op = this.operations.create({ kind: JAVA_PROVISION_OPERATION, instanceId });
    this.active.set(instanceId, op);
    this.operations.start(op, async context => {
      try {
        return await this.provision(plan, op.id, { ...context, actor, requestId });
      } catch (error) {
        throw publicFailure(error, context.signal);
      } finally {
        this.active.delete(instanceId);
      }
    });
    return op;
  }

  libraryOptions() {
    return {
      provider: 'Eclipse Adoptium',
      majors: LIBRARY_MAJORS,
      architectures: this.platform === 'darwin' ? Object.keys(ARCHITECTURES) : [],
      preferredArchitecture: this.architecture,
      operationId: this.libraryActive?.id ?? null,
    };
  }

  async libraryPlan(input, signal = AbortSignal.timeout(30_000)) {
    const { major, architecture } = input ?? {};
    if (!LIBRARY_MAJORS.includes(major) || !Object.hasOwn(ARCHITECTURES, architecture)) {
      throw ERRORS.BAD_REQUEST('请选择 Java 主版本和 macOS 架构。');
    }
    if (this.platform !== 'darwin') throw provisionError('JAVA_PROVISION_UNSUPPORTED', '此入口提供 macOS 的官方 Java。');
    try {
      const asset = await discover(major, architecture, signal, this.transport);
      return { provider: 'Eclipse Adoptium', major, architecture, ...asset };
    } catch (error) {
      throw publicFailure(error, signal, provisionError('JAVA_LIBRARY_METADATA_UNAVAILABLE', '暂时无法核对 Adoptium 发行包，请重试。', 502));
    }
  }

  startLibrary(input, { actor = 'local-shell', requestId = null } = {}) {
    if (!input || Object.keys(input).sort().join(',') !== 'architecture,confirm,expectedSha256,major' ||
        input.confirm !== true || !SHA256.test(input.expectedSha256 ?? '') ||
        !LIBRARY_MAJORS.includes(input.major) || !Object.hasOwn(ARCHITECTURES, input.architecture)) {
      throw ERRORS.BAD_REQUEST('请核对所选官方发行包，再确认下载。');
    }
    if (this.closing || this.libraryActive) throw provisionError('JAVA_PROVISION_BUSY', '已有全局 Java 安装任务。');
    const op = this.operations.create({ kind: JAVA_LIBRARY_OPERATION });
    this.libraryActive = op;
    this.operations.start(op, async ({ signal, progress, beginCommit }) => {
      let staging;
      try {
        const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]);
        progress({ phase: 'discover' });
        const asset = await this.libraryPlan(input, metadataSignal);
        if (asset.sha256 !== input.expectedSha256) throw provisionError('JAVA_LIBRARY_PLAN_CHANGED', '发行包校验值已变化，请重新核对。', 412);
        const plan = { requiredMajor: input.major, architecture: input.architecture };
        let runtime = this.findInstalled(asset, plan);
        if (!runtime) {
          let archivePath;
          ({ staging, archivePath } = await this.downloadAsset(asset, signal, progress));
          try {
            runtime = await this.installer.install({
              archivePath, sha256: asset.sha256, expectedMajor: plan.requiredMajor,
              expectedArch: plan.architecture, sourceUrl: asset.url,
            }, {
              signal, progress, beginCommit, actor, requestId, sourceKind: 'adoptium_api',
              validateBuild: probe => {
                if (!sameBuild(probe, asset, plan)) throw provisionError('JAVA_ADOPTIUM_BUILD_MISMATCH', 'Java 探测结果与官方发行包不一致。', 422);
              },
            });
          } catch (error) {
            if (error.code !== 'RUNTIME_ALREADY_INSTALLED') throw error;
            runtime = this.findInstalled(asset, plan);
            if (!runtime) throw error;
          }
        }
        return { runtimeId: runtime.id };
      } catch (error) {
        if (!signal.aborted && error.code === 'JAVA_PROBE_FAILED' && input.architecture !== this.architecture) {
          throw provisionError('JAVA_LIBRARY_ARCH_NOT_RUNNABLE', '此 Mac 无法运行所选架构的 Java。请选择本机架构，或先确认系统支持运行该架构。', 422);
        }
        throw publicFailure(error, signal);
      } finally {
        try { if (staging) await rm(staging, { recursive: true, force: true }); }
        finally { this.libraryActive = null; }
      }
    });
    return op;
  }

  async downloadAsset(asset, signal, progress) {
    for (const dir of [this.installer.root, path.dirname(this.downloadRoot), this.downloadRoot]) {
      await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      if (!(await lstat(dir)).isDirectory()) throw ERRORS.PATH_ESCAPE();
    }
    const staging = await mkdtemp(path.join(this.downloadRoot, 'download-'));
    const archivePath = path.join(staging, asset.fileName);
    try {
      // Keep partial bytes only in this operation's private staging directory.
      // Every attempt starts at the reviewed GitHub URL and rechecks redirects.
      const partialPath = path.join(staging, '.partial');
      let resumeFrom = null;
      const budget = new JavaDownloadBudget();
      for (;;) {
        signal.throwIfAborted();
        let reportedBytes = resumeFrom?.bytes ?? 0;
        let reportedAt = Date.now();
        const report = bytes => {
          progress({ phase: 'download', done: bytes, total: asset.size, bytes, attempt: budget.attempt });
          reportedAt = Date.now();
          reportedBytes = bytes;
        };
        report(reportedBytes);
        try {
          await downloadVerified(asset.url, {
            resolver: this.transport.resolver, requestImpl: this.transport.requestImpl,
            dest: archivePath, allowedHosts: ASSET_HOSTS, hashes: { sha256: asset.sha256 },
            size: asset.size, maxBytes: MAX_PACKAGE_BYTES, idleTimeoutMs: this.idleTimeoutMs,
            mode: 0o600, signal, partialPath, resumeFrom, keepPartial: true,
            onProgress: bytes => {
              if (bytes < reportedBytes || bytes - reportedBytes >= 4 * 1024 * 1024
                  || Date.now() - reportedAt >= 2000 || bytes === asset.size) report(bytes);
            },
          });
          break;
        } catch (error) {
          signal.throwIfAborted();
          const reset = resumeFrom && (error.code === 'RANGE_INVALID'
            || (error.code === 'HTTP_ERROR' && error.detail?.status === 416));
          if (!reset && !transient(error)) throw error;
          const partial = await lstat(partialPath).catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (partial && !partial.isFile()) throw ERRORS.PATH_ESCAPE();
          resumeFrom = !reset && partial?.size > 0 && partial.size < asset.size
            ? { path: partialPath, bytes: partial.size } : null;
          const waitMs = budget.nextDelay(resumeFrom?.bytes ?? 0);
          if (waitMs === null) throw error;
          if (!resumeFrom) await rm(partialPath, { force: true });
          await delay(waitMs, undefined, { signal });
        }
      }
      return { staging, archivePath };
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  async provision(plan, operationId, { signal, progress, beginCommit, actor, requestId }) {
    signal.throwIfAborted();
    const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]);
    progress({ phase: 'discover' });
    if (plan.requiredMajor === null) {
      let major;
      try {
        major = await getJavaMajor(plan.gameVersion, { ...this.transport, signal: metadataSignal });
      } catch (error) {
        if (error.code !== 'VERSION_NOT_FOUND') throw error;
      }
      if (!Number.isSafeInteger(major) || major < 1) {
        throw provisionError('JAVA_GAME_REQUIREMENT_UNKNOWN', 'Minecraft 官方版本元数据未提供可用的 Java 版本。');
      }
      plan = { ...plan, requiredMajor: major };
    }
    const asset = await discover(plan.requiredMajor, plan.architecture, metadataSignal, this.transport);
    this.assertCurrent(plan);
    let staging;
    try {
      let archivePath = null;
      if (!this.findInstalled(asset, plan)) {
        ({ staging, archivePath } = await this.downloadAsset(asset, signal, progress));
      }

      return await this.locks.withLock(plan.instanceId, { purpose: 'java-binding', operationId, signal }, async ({ ownerToken }) => {
        const recheck = () => {
          this.locks.assertOwned(plan.instanceId, ownerToken, { purpose: 'java-binding' });
          this.assertCurrent(plan);
        };
        recheck();
        let binding;
        const save = (runtime, withinTransaction) => {
          recheck();
          binding = this.java.setBinding(plan.instanceId, { runtimeId: runtime.id, confirm: true }, {
            actor, requestId, withinTransaction,
          }).binding;
        };
        let runtime = this.findInstalled(asset, plan);
        if (!runtime) {
          if (!archivePath) throw provisionError('JAVA_PROVISION_RUNTIME_CHANGED', '可复用的 Java 运行时已变化，请重试。');
          try {
            runtime = await this.installer.install({
              archivePath, sha256: asset.sha256, expectedMajor: plan.requiredMajor,
              expectedArch: plan.architecture, sourceUrl: asset.url,
            }, {
              signal, progress, beginCommit: () => { recheck(); beginCommit(); },
              validateBuild: probe => {
                if (!sameBuild(probe, asset, plan)) throw provisionError('JAVA_ADOPTIUM_BUILD_MISMATCH', 'Java 探测结果与官方发行包不一致。', 422);
              },
              commitRuntime: installed => save(installed, true), sourceKind: 'adoptium_api', actor, requestId,
            });
          } catch (error) {
            if (error.code !== 'RUNTIME_ALREADY_INSTALLED') throw error;
            runtime = this.findInstalled(asset, plan);
            if (!runtime) throw error;
          }
          if (binding) this.java.publishBinding(plan.instanceId, binding);
        }
        if (!binding) {
          recheck();
          const current = this.java.bindings.activeForInstance(plan.instanceId);
          if (current?.runtimeId === runtime.id && current.resolvedAbsPath === runtime.realPath &&
              current.resolvedVersion === runtime.version && current.resolvedVendor === runtime.vendor &&
              current.resolvedArch === runtime.arch && current.checksum === runtime.sha256) {
            binding = current;
          } else {
            progress({ phase: 'bind' });
            beginCommit();
            save(runtime, false);
          }
        }
        return { instanceId: plan.instanceId, bindingId: binding.id, runtimeId: runtime.id };
      });
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  }

  findInstalled(asset, plan) {
    const runtime = this.java.runtimes.list().find(item => item.kind === 'managed' && item.sha256 === asset.sha256);
    if (!runtime) return null;
    if (runtime.state === 'missing') throw provisionError('JAVA_PROVISION_RESTORE_REQUIRED', '此官方 Java 已回收，请先在资源库中恢复。');
    try {
      if (runtime.state === 'active' && runtime.verifiedAtMs > 0 && sameBuild(runtime, asset, plan) &&
          resolveJavaExecutable(runtime.realPath) === runtime.realPath) return runtime;
    } catch { /* unavailable launcher */ }
    throw provisionError('JAVA_PROVISION_RUNTIME_CHANGED', '已登记的官方 Java 运行时无法校验。');
  }

  async stop() {
    this.closing = true;
    const active = [...this.active.values(), ...(this.libraryActive ? [this.libraryActive] : [])];
    for (const op of active) {
      if (!op.committing && op.cancellable && ['running', 'queued'].includes(op.state)) this.operations.cancel(op.id);
    }
    await Promise.allSettled(active.map(op => this.operations.whenSettled(op.id)));
  }
}
