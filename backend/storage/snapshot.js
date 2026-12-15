// 快照引擎：staging → manifest/hash → 原子 rename → 索引。
// 热备只走适配器协议（save-off → flush 确认 → 快照 → finally save-on）；
// 适配器 unsupported 时默认拒绝在运行中快照（可显式 stopIfRunning 改停服备份）。
// APFS clone 仅作同卷可选加速（受控 cp -c）；失败/跨卷一律 portable 流式 copy。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { STORAGE_ERRORS } from './errors.js';
import { ApiError } from '../core/errors.js';
import {
  instanceLayout,
  ensureLayout,
  snapshotDir,
  checkQuota,
  removeDirSafe,
  assertSnapshotId,
  assertRealPathInside,
} from './paths.js';
import { acquireLock } from './locks.js';
import { scanTreeAsync, copyTreePortable, cloneTreeViaCp, normalizeIgnorePatterns } from './copy.js';
import { buildManifest, manifestFromEntries, writeManifest, writeMeta, readMeta, readManifest, verifySnapshotData, fsyncDir, META_FILE, MANIFEST_FILE } from './manifest.js';
import { discoverWorlds, registerDiscoveredWorlds, readServerProperties, primaryWorldRelPath } from './worlds.js';
import { legacyArchivePaths } from './restore-recovery.js';
import { encodeCursor } from './repo.js';
import { uuidv7 } from '../core/ids.js';

export const SNAPSHOT_KINDS = Object.freeze(['manual', 'scheduled', 'pre_restore', 'pre_upgrade', 'post_stop']);
const HISTORY_CATEGORIES = new Set([...SNAPSHOT_KINDS, 'imported', 'unknown']);
const MANUAL_HISTORY = new Set(['manual', 'imported', 'unknown']);
const CLEANUP_SKIP_CODES = new Set([
  'STORAGE_INVALID_SNAPSHOT', 'STORAGE_SNAPSHOT_PROTECTED', 'STORAGE_SNAPSHOT_DELETE_FAILED_RESTORED',
  'STORAGE_SNAPSHOT_DELETE_RECOVERY_REQUIRED', 'STORAGE_SNAPSHOT_DELETE_CAS_FAILED', 'STORAGE_RETENTION_STALE',
]);

function historyCategory(row, history) {
  if (row.kind !== 'manual') return row.kind;
  if (history.source === 'imported') return 'imported';
  return row.consistency === 'unknown' ? 'unknown' : 'manual';
}

export class SnapshotService {
  /**
   * @param {{
   *   repo: import('./repo.js').StorageRepository,
   *   runtime: {get: Function, isRunning: Function, adapterFor?: Function, stop?: Function},
   *   events?: {publish: Function}|null,
   *   uuid?: () => string, now?: () => number,
   *   statfsSync?: Function, backupsRoot?: string|null,
   *   quotaMarginBytes?: number, copyChunkBytes?: number, hashConcurrency?: number,
   *   allowClone?: boolean, cpPath?: string,
   * }} deps
   */
  constructor(deps) {
    this.repo = deps.repo;
    this.runtime = deps.runtime;
    this.events = deps.events ?? null;
    this.uuid = deps.uuid ?? uuidv7;
    this.now = deps.now ?? Date.now;
    this.statfsSync = deps.statfsSync ?? fs.statfsSync;
    this.backupsRoot = deps.backupsRoot ?? null;
    this.quotaMarginBytes = deps.quotaMarginBytes ?? 256 * 1024 * 1024;
    this.copyChunkBytes = deps.copyChunkBytes ?? 1024 * 1024;
    this.hashConcurrency = deps.hashConcurrency ?? 1;
    this.allowClone = deps.allowClone ?? true;
    this.cpPath = deps.cpPath ?? '/bin/cp';
    this.fsImpl = deps.fsImpl ?? fs.promises;
  }

  instance(instanceId) {
    const instance = this.runtime.get(instanceId);
    if (!instance?.rootDir) throw STORAGE_ERRORS.INVALID_INSTANCE(undefined, { instanceId });
    return instance;
  }

  layoutFor(instanceId, { create = true } = {}) {
    const instance = this.instance(instanceId);
    const backupsDir = this.backupsRoot ? path.join(this.backupsRoot, instanceId) : null;
    const layout = instanceLayout(instance.rootDir, { backupsDir });
    if (create) ensureLayout(layout);
    return { instance, layout };
  }

  emit(topic, data, instanceId) {
    try {
      this.events?.publish?.(topic, data, { instanceId });
    } catch {
      /* 事件总线故障不应破坏存储操作 */
    }
  }

  /** 发现世界并注册；返回 warnings（改名疑似等）。 */
  discover(instanceId) {
    const { instance } = this.layoutFor(instanceId);
    const props = readServerProperties(instance.rootDir);
    const discovered = discoverWorlds(instance.rootDir, {
      serverPropertiesText: props, excludedWorldPaths: legacyArchivePaths(this.repo, instanceId),
    });
    const registered = registerDiscoveredWorlds(this.repo, instanceId, discovered, { now: this.now(), uuid: () => this.uuid() });
    return registered;
  }

  resolveWorld(instanceId, { worldId = null, worldRelPath = null } = {}) {
    let worlds = this.registeredWorlds(instanceId);
    if (worlds.length === 0) worlds = this.discover(instanceId).worlds;
    if (worldId) {
      const world = worlds.find((w) => w.id === worldId);
      if (!world) throw STORAGE_ERRORS.INVALID_WORLD(undefined, { worldId });
      return world;
    }
    if (worldRelPath) {
      const world = worlds.find((w) => w.relPath === worldRelPath);
      if (!world) throw STORAGE_ERRORS.INVALID_WORLD(undefined, { worldRelPath });
      return world;
    }
    const { instance } = this.layoutFor(instanceId);
    const primaryRel = primaryWorldRelPath(instance.rootDir, readServerProperties(instance.rootDir));
    const primary = worlds.find((w) => (primaryRel && w.relPath === primaryRel) || w.kind === 'primary') ?? worlds[0];
    if (!primary) throw STORAGE_ERRORS.INVALID_WORLD('实例内未发现世界（缺少 level.dat）', { instanceId });
    return primary;
  }

  registeredWorlds(instanceId) {
    const archives = legacyArchivePaths(this.repo, instanceId);
    return this.repo.listWorlds(instanceId).filter(world => !archives.has(world.relPath));
  }

  instanceMeta(instance) {
    const binding = instance.javaBinding ?? null;
    return {
      gameVersion: instance.mcVersion ?? instance.gameVersion ?? null,
      core: {
        type: instance.core?.type ?? instance.core ?? null,
        version: instance.core?.version ?? instance.coreVersion ?? null,
        loader: instance.core?.loader ?? instance.loader ?? null,
        loaderVersion: instance.core?.loaderVersion ?? instance.loaderVersion ?? null,
      },
      javaBinding: binding
        ? {
            runtimeId: binding.runtimeId ?? instance.javaBindingId ?? null,
            vendor: binding.vendor ?? null,
            build: binding.build ?? null,
            arch: binding.arch ?? null,
            verified: binding.verified ?? null,
          }
        : instance.javaBindingId
          ? { runtimeId: instance.javaBindingId, vendor: null, build: null, arch: null, verified: null }
          : null,
    };
  }

  /** 解析快照模式：运行中且无 hot 适配器（或不能确认）时拒绝；不产生副作用。 */
  resolveMode(instanceId, { mode = 'auto', stopIfRunning = false, requireHot = false } = {}) {
    const running = Boolean(this.runtime.isRunning?.(instanceId));
    let effectiveMode = mode;
    if (effectiveMode === 'auto') effectiveMode = running ? 'hot' : 'stopped';
    if (effectiveMode === 'hot' && !running) {
      if (requireHot) throw STORAGE_ERRORS.QUIESCE_UNSUPPORTED({ instanceId, reason: 'not-running' });
      effectiveMode = 'stopped';
    }
    if (effectiveMode !== 'hot' && running && !stopIfRunning) {
      throw STORAGE_ERRORS.INSTANCE_RUNNING({ instanceId, hint: '停服备份需要实例已停止' });
    }
    let adapter = null;
    let transientPatterns = [];
    if (effectiveMode === 'hot' && running) {
      adapter = this.runtime.adapterFor?.(instanceId) ?? null;
      const capability = adapter?.capability?.() ?? 'unsupported';
      if (capability !== 'hot') {
        if (!stopIfRunning) throw STORAGE_ERRORS.QUIESCE_UNSUPPORTED({ instanceId, capability, hint: '使用 stopIfRunning=true 走停服备份' });
        effectiveMode = 'stopped';
        adapter = null;
      } else {
        if (typeof adapter.quiesce !== 'function' || typeof adapter.release !== 'function') {
          throw STORAGE_ERRORS.QUIESCE_UNSUPPORTED({ instanceId, reason: 'adapter-missing-quiesce-or-release' });
        }
        if (typeof adapter.transientFiles === 'function') {
          transientPatterns = normalizeIgnorePatterns(adapter.transientFiles());
        }
      }
    }
    return { running, effectiveMode, hot: effectiveMode === 'hot', adapter, transientPatterns };
  }

  /** 路由层同步预检：运行中无 hot adapter 必须在启动 Operation 前返回 409，而不是 202 后失败。 */
  preflight(instanceId, options = {}) {
    return this.resolveMode(instanceId, options);
  }

  /**
   * 创建快照。
   * @param {string} instanceId
   * @param {{worldId?: string, worldRelPath?: string, kind?: string, mode?: 'auto'|'hot'|'stopped',
   *          stopIfRunning?: boolean, clone?: boolean, reusePreviousManifest?: boolean,
   *          adapterTimeoutMs?: number, stopTimeoutMs?: number, operationId?: string,
   *          requireHot?: boolean, beginCommit?: Function}} [options]
   */
  async create(instanceId, options = {}) {
    const {
      kind = 'manual',
      mode = 'auto',
      requireHot = false,
      adapterTimeoutMs = 30_000,
      stopTimeoutMs = 120_000,
      clone = this.allowClone,
      reusePreviousManifest = false,
      signal = null,
      onProgress = null,
      beginCommit = null,
    } = options;
    if (!SNAPSHOT_KINDS.includes(kind)) throw STORAGE_ERRORS.CONFIG_INVALID(`未知快照类型：${kind}`);
    const operationId = options.operationId ?? this.uuid();
    const instance = this.instance(instanceId);
    const world = this.resolveWorld(instanceId, options);
    const { layout } = this.layoutFor(instanceId);
    const lock = acquireLock(path.join(layout.locks, 'snapshot.lock'), { purpose: 'snapshot', now: this.now() });
    if (signal?.aborted) {
      lock.release();
      throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted-before-start' });
    }
    const startedAtMs = this.now();
    const snapshotId = this.uuid();
    const staging = path.join(layout.backups, `.staging-${snapshotId}`);
    let repoRow = null;
    let hot = false;
    let adapter = null;
    let cloneUsed = false;
    let warnings = [];
    let ignored = [];
    const progress = this.throttledProgress(instanceId, operationId, startedAtMs, onProgress);
    try {
      const plan = this.resolveMode(instanceId, { mode, requireHot, stopIfRunning: options.stopIfRunning === true });
      adapter = plan.adapter;
      hot = plan.hot;
      let effectiveMode = plan.effectiveMode;
      if (plan.running && !plan.hot && plan.effectiveMode === 'stopped' && options.stopIfRunning) {
        await this.stopInstance(instanceId, stopTimeoutMs);
        if (this.runtime.isRunning?.(instanceId)) throw STORAGE_ERRORS.STOP_FAILED({ instanceId });
        effectiveMode = 'stopped';
      }
      const transientPatterns = plan.transientPatterns;

      // 源大小（stat 扫描）→ 配额预检（保守逻辑大小 + margin）
      const worldAbs = assertRealPathInside(instance.rootDir, world.absPath ?? path.join(instance.rootDir, world.relPath), { label: 'snapshot-world' });
      const scanBestEffort = await scanTreeAsync(worldAbs, { signal, onVanished: 'ignore-collect', fsImpl: this.fsImpl });
      const sourceFiles = scanBestEffort.entries;
      const sourceBytes = sourceFiles.filter((e) => e.kind === 'file').reduce((a, e) => a + e.size, 0);
      const quota = checkQuota(layout.backups, sourceBytes, { marginBytes: this.quotaMarginBytes, statfsSync: this.statfsSync });
      if (!quota.ok) throw STORAGE_ERRORS.QUOTA_EXCEEDED({ instanceId, worldRelPath: world.relPath, ...quota });

      repoRow = this.repo.insertSnapshot({
        id: snapshotId,
        instanceId,
        worldId: world.id,
        kind,
        consistency: effectiveMode === 'hot' ? 'quiesced' : 'stopped',
        state: 'creating',
        createdAtMs: startedAtMs,
        completedAtMs: null,
        gameVersion: instance.mcVersion ?? null,
        coreType: instance.core?.type ?? instance.core ?? null,
        coreVersion: instance.core?.version ?? instance.coreVersion ?? null,
        loaderType: instance.core?.loader ?? instance.loader ?? null,
        loaderVersion: instance.core?.loaderVersion ?? instance.loaderVersion ?? null,
        javaRuntimeId: instance.javaBinding?.runtimeId ?? instance.javaBindingId ?? null,
        javaVendor: instance.javaBinding?.vendor ?? null,
        javaBuild: instance.javaBinding?.build ?? null,
        javaArch: instance.javaBinding?.arch ?? null,
        javaVerified: instance.javaBinding?.verified ?? null,
        serverJarSha256: null,
        manifestFormat: 1,
        manifestPath: null,
        manifestSha256: null,
        totalFiles: 0,
        totalBytes: sourceBytes,
        cloneUsed: 0,
        errorCode: null,
        errorMessage: null,
        parentSnapshotId: null,
      });
      this.emit('storage.snapshot.progress', { operationId, snapshotId, progress: { phase: 'quiesce', done: 0, total: 1, bytes: 0 } }, instanceId);

      const capture = async (signal) => {
        fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
        const dataDir = path.join(staging, 'data');
        const sourceManifest = hot ? await buildManifest(worldAbs, {
          signal, ignorePatterns: transientPatterns, fsImpl: this.fsImpl,
        }) : null;
        let manifest;
        if (clone) {
          const cloned = await cloneTreeViaCp(worldAbs, dataDir, { cpPath: this.cpPath, signal });
          if (!cloned.ok && cloned.reason === 'aborted') throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted-during-clone' });
          if (cloned.ok) {
            cloneUsed = true;
            const reuse = !hot && reusePreviousManifest ? await this.previousManifest(instanceId, world.id) : null;
            manifest = await buildManifest(dataDir, {
              concurrency: this.hashConcurrency,
              reuse,
              onProgress: progress,
              signal,
              ignorePatterns: transientPatterns,
              fsImpl: this.fsImpl,
            });
          } else {
            warnings.push({ type: 'clone-fallback', reason: cloned.reason });
          }
        }
        if (!manifest) {
          const copied = await copyTreePortable(worldAbs, dataDir, {
            chunkBytes: this.copyChunkBytes,
            onProgress: progress,
            signal,
            ignorePatterns: transientPatterns,
            fsImpl: this.fsImpl,
          });
          manifest = hot
            ? await buildManifest(dataDir, { signal, fsImpl: this.fsImpl, concurrency: this.hashConcurrency })
            : manifestFromEntries(copied.entries, { root: dataDir });
          ignored = copied.ignored ?? [];
        }
        if (hot) {
          const after = await buildManifest(worldAbs, { signal, ignorePatterns: transientPatterns, fsImpl: this.fsImpl });
          const structure = tree => tree.entries.filter(e => e.kind !== 'file')
            .map(e => JSON.stringify([e.kind, e.path, e.target])).sort().join('\n');
          const sourceStructure = structure(sourceManifest);
          if (after.manifestHash !== sourceManifest.manifestHash || structure(after) !== sourceStructure) {
            throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ snapshotId, reason: 'source-changed-while-quiesced' });
          }
          if (manifest.manifestHash !== sourceManifest.manifestHash || structure(manifest) !== sourceStructure) {
            throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ snapshotId, reason: 'staged-copy-mismatch' });
          }
        }
        if (manifest.ignored?.length) ignored = manifest.ignored;
        for (const item of ignored) warnings.push({ type: 'ignored-transient', path: item.path, reason: item.reason });
        if (ignored.length > 0) {
          this.emit('storage.snapshot.warning', { operationId, snapshotId, ignored }, instanceId);
        }
        return manifest;
      };

      let manifest;
      let quiesceEvidence = null;
      if (hot) {
        try {
          const quiesceResult = await this.withTimeout(adapter.quiesce({ timeoutMs: adapterTimeoutMs, signal }), adapterTimeoutMs, { instanceId });
          quiesceEvidence = { evidence: quiesceResult?.evidence ?? null, atMs: this.now() };
          const watchdog = quiesceResult?.signal;
          const captureSignal = watchdog && signal ? AbortSignal.any([signal, watchdog]) : watchdog ?? signal;
          manifest = await capture(captureSignal);
        } finally {
          try {
            await adapter.release();
          } catch (error) {
            throw STORAGE_ERRORS.QUIESCE_RELEASE_FAILED({ instanceId, snapshotId, cause: String(error?.message ?? error) });
          }
        }
      } else {
        manifest = await capture(signal);
      }
      if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted-before-publication' });
      const manifestFile = await writeManifest(staging, manifest);
      const meta = {
        schema: 'mc001.snapshot.v1',
        id: snapshotId,
        instanceId,
        kind,
        consistency: effectiveMode === 'hot' ? 'quiesced' : 'stopped',
        createdAtMs: startedAtMs,
        completedAtMs: this.now(),
        world: {
          id: world.id,
          relPath: world.relPath,
          levelName: world.levelName ?? null,
          dataVersion: world.dataVersion ?? null,
          versionName: world.versionName ?? null,
          levelFingerprint: world.fingerprint ?? null,
        },
        instance: this.instanceMeta(instance),
        manifest: { format: 1, file: manifestFile.file, sha256: manifestFile.sha256, bytes: manifestFile.bytes, manifestHash: manifest.manifestHash, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes },
        cloneUsed,
        warnings,
        ignored,
        ...(quiesceEvidence ? { quiesce: quiesceEvidence } : {}),
      };
      await writeMeta(staging, meta);
      assertRealPathInside(layout.backups, staging, { label: 'staging' });
      if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted-before-publication' });
      beginCommit?.();
      fs.renameSync(staging, snapshotDir(layout, snapshotId));
      await fsyncDir(layout.backups);
      repoRow = this.repo.updateSnapshot(instanceId, snapshotId, {
        state: 'ready',
        completedAtMs: meta.completedAtMs,
        manifestPath: `${manifestFile.file}`,
        manifestSha256: manifestFile.sha256,
        totalFiles: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        cloneUsed: cloneUsed ? 1 : 0,
        warningsJson: JSON.stringify(warnings),
      });
      this.emit(
        'storage.snapshot.completed',
        {
          operationId,
          snapshotId,
          state: 'ready',
          manifestHash: manifest.manifestHash,
          fileCount: manifest.fileCount,
          totalBytes: manifest.totalBytes,
          consistency: meta.consistency,
        },
        instanceId,
      );
      return this.view(repoRow);
    } catch (error) {
      try {
        if (fs.existsSync(staging)) removeDirSafe(staging, { allowedRoots: [layout.backups] });
      } catch {
        /* 清理失败保留现场 */
      }
      if (repoRow) {
        try {
          this.repo.updateSnapshot(instanceId, snapshotId, {
            state: 'failed',
            completedAtMs: this.now(),
            errorCode: error?.code ?? 'STORAGE_SNAPSHOT_FAILED',
            errorMessage: String(error?.message ?? error),
          });
        } catch {
          /* 索引更新失败不覆盖原始错误 */
        }
      }
      this.emit('storage.snapshot.completed', { operationId, snapshotId, state: 'failed', error: { code: error?.code ?? 'STORAGE_SNAPSHOT_FAILED', message: String(error?.message ?? error) } }, instanceId);
      if (error instanceof ApiError) throw error;
      throw STORAGE_ERRORS.SNAPSHOT_FAILED(String(error?.message ?? error), { cause: String(error?.message ?? error) });
    } finally {
      lock.release();
    }
  }

  async previousManifest(instanceId, worldId) {
    const prev = this.repo.listSnapshots(instanceId, { worldId, limit: 1 }).items[0];
    if (!prev || prev.state !== 'ready' || !prev.manifestPath) return null;
    try {
      const { layout } = this.layoutFor(instanceId);
      const manifest = await readManifest(snapshotDir(layout, prev.id));
      return { files: new Map(manifest.fileEntries.map((e) => [e.path, { size: e.size, mtimeNs: e.mtimeNs, ino: e.ino, sha256: e.sha256 }])) };
    } catch {
      return null;
    }
  }

  throttledProgress(instanceId, operationId, startedAtMs, onProgress = null) {
    let last = 0;
    return (payload) => {
      onProgress?.(payload);
      const nowMs = this.now();
      if (nowMs - last < 250 && payload.done !== payload.total) return;
      last = nowMs;
      this.emit('storage.snapshot.progress', { operationId, progress: payload }, instanceId);
    };
  }

  async withTimeout(promise, timeoutMs, details) {
    if (!promise || typeof promise.then !== 'function') return promise;
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(STORAGE_ERRORS.QUIESCE_TIMEOUT({ ...details, timeoutMs })), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stopInstance(instanceId, timeoutMs) {
    if (typeof this.runtime.stop !== 'function') throw STORAGE_ERRORS.STOP_FAILED({ instanceId, reason: 'runtime-stop-unavailable' });
    const res = await this.runtime.stop(instanceId, { graceful: true, timeoutMs });
    if (!res?.stopped || res.graceful === false) throw STORAGE_ERRORS.STOP_FAILED({ instanceId, result: res });
    return res;
  }

  /**
   * 从快照自身的不可变 meta.json 读取历史世界事实（不 join 当前 storage_worlds，避免把“当前名称”当历史）。
   * meta schema mc001.snapshot.v1 在创建时已写入 world{id,relPath,levelName,dataVersion,versionName}；
   * legacy/缺失/不合法 → world:null 且保留 worldId，绝不从当前世界推导。
   */
  historyFieldsFromMeta(row, meta) {
    const schema = ['mc001.snapshot.v0', 'mc001.snapshot.v1'].includes(meta?.schema) ? meta.schema : null;
    const matches = schema === 'mc001.snapshot.v1' && meta.instanceId === row.instanceId && meta.id === row.id;
    const origin = matches && meta.source === 'imported' ? { source: 'imported' } : {};
    const legacy = { world: null, worldCapture: 'legacy-missing', metadataSchema: schema, ...origin };
    if (!matches || !meta.world || typeof meta.world !== 'object') return legacy;
    const w = meta.world;
    if (w.id !== row.worldId) return legacy;
    const relPath = w.relPath;
    if (typeof relPath !== 'string' || relPath.length > 4096 || path.isAbsolute(relPath)
      || path.win32.isAbsolute(relPath) || /[\x00-\x1f\\]/.test(relPath)
      || relPath.split('/').some((part) => !part || part === '.' || part === '..')) return legacy;
    return {
      world: {
        id: w.id,
        relPath,
        levelName: typeof w.levelName === 'string' ? w.levelName : null,
        dataVersion: Number.isInteger(w.dataVersion) ? w.dataVersion : null,
        versionName: typeof w.versionName === 'string' ? w.versionName : null,
      },
      worldCapture: 'snapshot-meta',
      metadataSchema: schema,
      ...origin,
    };
  }

  async readStoredMeta(instanceId, snapshotId) {
    const { layout } = this.layoutFor(instanceId, { create: false });
    const dir = snapshotDir(layout, snapshotId);
    const base = path.resolve(this.backupsRoot ?? layout.root);
    const baseInfo = await fsp.lstat(base);
    if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) throw new Error('unsafe snapshot root');
    const canonicalBase = await fsp.realpath(base);
    const expectedDir = path.join(canonicalBase, path.relative(base, dir));
    const dirInfo = await fsp.lstat(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || await fsp.realpath(dir) !== expectedDir) throw new Error('unsafe snapshot directory');
    const file = path.join(dir, META_FILE);
    const before = await fsp.lstat(file);
    const maxBytes = 64 * 1024;
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maxBytes) throw new Error('unsafe snapshot metadata file');
    const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const pinned = await handle.stat();
      if (!pinned.isFile() || pinned.nlink !== 1 || pinned.dev !== before.dev || pinned.ino !== before.ino || pinned.size !== before.size) throw new Error('snapshot metadata identity changed');
      const bytes = Buffer.alloc(pinned.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== pinned.size || after.size !== pinned.size || after.mtimeMs !== pinned.mtimeMs) throw new Error('snapshot metadata changed');
      return { meta: JSON.parse(bytes.subarray(0, offset).toString('utf8')), dir: expectedDir };
    } finally {
      await handle.close();
    }
  }

  async historyFieldsFor(instanceId, row) {
    try {
      const { meta } = await this.readStoredMeta(instanceId, row.id);
      return this.historyFieldsFromMeta(row, meta);
    } catch {
      return { world: null, worldCapture: 'legacy-missing', metadataSchema: null };
    }
  }

  deletionProtections(instanceId, rows) {
    const ready = rows.filter(row => row.state === 'ready');
    const ordinary = ready.filter(row => row.kind !== 'pre_restore');
    const referenced = ordinary.length ? this.repo.referencedSnapshotIds(instanceId, ordinary.map(row => row.id)) : new Set();
    const latestByWorld = new Map();
    const reasons = new Map();
    for (const row of ready) {
      if (row.kind === 'pre_restore') reasons.set(row.id, { reason: 'pre-restore' });
      else if (referenced.has(row.id)) reasons.set(row.id, { reason: 'referenced-by-restore' });
      else {
        if (!latestByWorld.has(row.worldId)) {
          const page = this.repo.listSnapshots(instanceId, { worldId: row.worldId, limit: 1, readyOnly: true });
          latestByWorld.set(row.worldId, page.items[0]?.id);
        }
        if (latestByWorld.get(row.worldId) === row.id) reasons.set(row.id, { reason: 'latest' });
      }
    }
    return reasons;
  }

  /** API history detail：在现有 view 上追加不可变 world 快照元数据（additive，不改 manifest/hash）。 */
  async getWithWorld(instanceId, snapshotId) {
    const { row, view } = this.get(instanceId, snapshotId);
    const history = await this.historyFieldsFor(instanceId, row);
    const protections = this.deletionProtections(instanceId, [row]);
    return { ...view, ...history, category: historyCategory(row, history), deleteProtection: protections.get(row.id) ?? null };
  }

  /** Match immutable history across pages, including old imports stored as kind=manual. */
  async listWithWorld(instanceId, { category = null, worldId, cursor = null, limit = 20 } = {}) {
    if (category !== null && !HISTORY_CATEGORIES.has(category)) throw STORAGE_ERRORS.CONFIG_INVALID('未知备份分类');
    const pageSize = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 20)));
    const filterMeta = MANUAL_HISTORY.has(category);
    const kind = filterMeta ? 'manual' : category;
    const matches = [];
    let nextCursor = null;
    do {
      const page = this.list(instanceId, { worldId, kind, cursor, limit: filterMeta ? Math.min(40, pageSize + 1) : pageSize });
      const rows = await Promise.all(page.items.map(async (view) => {
        const history = await this.historyFieldsFor(instanceId, view);
        return { ...view, ...history, category: historyCategory(view, history) };
      }));
      matches.push(...rows.filter(row => !category || row.category === category));
      cursor = page.nextCursor;
      if (!filterMeta) {
        nextCursor = cursor;
        break;
      }
    } while (matches.length <= pageSize && cursor);
    const items = matches.slice(0, pageSize);
    if (matches.length > pageSize) nextCursor = encodeCursor(items.at(-1));
    const protections = this.deletionProtections(instanceId, items);
    return {
      items: items.map(item => ({ ...item, deleteProtection: protections.get(item.id) ?? null })),
      nextCursor,
    };
  }

  view(row) {
    if (!row) return null;
    return {
      id: row.id,
      instanceId: row.instanceId,
      worldId: row.worldId,
      kind: row.kind,
      consistency: row.consistency,
      state: row.state,
      createdAtMs: row.createdAtMs,
      completedAtMs: row.completedAtMs ?? null,
      gameVersion: row.gameVersion ?? null,
      core: {
        type: row.coreType ?? null,
        version: row.coreVersion ?? null,
        loader: row.loaderType ?? null,
        loaderVersion: row.loaderVersion ?? null,
      },
      javaBinding: {
        runtimeId: row.javaRuntimeId ?? null,
        vendor: row.javaVendor ?? null,
        build: row.javaBuild ?? null,
        arch: row.javaArch ?? null,
        verified: row.javaVerified ?? null,
      },
      manifest: {
        format: row.manifestFormat ?? null,
        path: row.manifestPath ?? null,
        sha256: row.manifestSha256 ?? null,
        fileCount: row.totalFiles ?? null,
        totalBytes: row.totalBytes ?? null,
      },
      cloneUsed: Boolean(row.cloneUsed),
      error: row.errorCode ? { code: row.errorCode, message: row.errorMessage ?? null } : null,
      warnings: row.warningsJson ? safeJson(row.warningsJson) : [],
    };
  }

  get(instanceId, snapshotId) {
    assertSnapshotId(snapshotId);
    const row = this.repo.getSnapshot(instanceId, snapshotId);
    if (row.state !== 'ready') throw STORAGE_ERRORS.INVALID_SNAPSHOT('快照尚不可用', { snapshotId, state: row.state });
    return { row, view: this.view(row) };
  }

  list(instanceId, query = {}) {
    this.instance(instanceId);
    const page = this.repo.listSnapshots(instanceId, query);
    return { items: page.items.map((row) => this.view(row)), nextCursor: page.nextCursor };
  }

  /** 完整校验：meta/manifest/data 的 hash 与文件集合。 */
  async verify(instanceId, snapshotId, { sample = null } = {}) {
    const { row } = this.get(instanceId, snapshotId);
    const { layout } = this.layoutFor(instanceId);
    const dir = snapshotDir(layout, snapshotId);
    const meta = await readMeta(dir);
    const manifest = await readManifest(dir);
    const data = await verifySnapshotData(dir, { sample });
    const manifestShaMatch = !row.manifestSha256 || row.manifestSha256 === manifest.compressedSha256;
    const manifestHashMatch = !meta.manifest?.manifestHash || meta.manifest.manifestHash === manifest.manifestHash;
    const ok = data.ok && manifestShaMatch && manifestHashMatch;
    return {
      ok,
      snapshotId,
      instanceId,
      manifestShaMatch,
      manifestHashMatch,
      dataOk: data.ok,
      checkedCount: data.checkedCount,
      fileCount: data.fileCount,
      missing: data.missing,
      mismatches: data.mismatches,
      manifestHash: manifest.manifestHash,
      cloneUsed: Boolean(row.cloneUsed),
      consistency: row.consistency,
    };
  }

  /** 分页读取清单（历史浏览；manifest 不塞进 SQLite）。 */
  async readManifestPage(instanceId, snapshotId, { offset = 0, limit = 100 } = {}) {
    const { layout } = this.layoutFor(instanceId);
    this.get(instanceId, snapshotId);
    const manifest = await readManifest(snapshotDir(layout, snapshotId));
    const start = Math.max(0, Number(offset) || 0);
    const size = Math.max(1, Math.min(1000, Number(limit) || 100));
    return {
      snapshotId,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      manifestHash: manifest.manifestHash,
      offset: start,
      items: manifest.fileEntries.slice(start, start + size),
      nextOffset: start + size < manifest.fileCount ? start + size : null,
    };
  }

  _snapshotPathState(layout, dir) {
    const backups = path.resolve(layout.backups);
    const abs = path.resolve(dir);
    // No-follow/containment: parent must be the exact canonical accessible
    // backups dir; do not use existsSync (EACCES/dangling symlink != absent).
    if (path.dirname(abs) !== backups || path.basename(abs) !== path.basename(dir)) return { state: 'uncertain', reason: 'containment' };
    let realRoot;
    try { realRoot = fs.realpathSync(backups); } catch { return { state: 'uncertain', reason: 'backups-unreadable' }; }
    if (realRoot !== backups) return { state: 'uncertain', reason: 'backups-not-canonical' };
    let rootStat;
    try { rootStat = fs.lstatSync(backups); } catch { return { state: 'uncertain', reason: 'backups-lstat' }; }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { state: 'uncertain', reason: 'backups-not-real-dir' };
    try { fs.accessSync(backups, fs.constants.R_OK | fs.constants.X_OK); } catch { return { state: 'uncertain', reason: 'backups-not-accessible' }; }
    let st;
    try { st = fs.lstatSync(abs); } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'absent' };
      return { state: 'uncertain', reason: `lstat-${error?.code ?? 'error'}` };
    }
    if (st.isSymbolicLink()) return { state: 'uncertain', reason: 'target-symlink' };
    if (!st.isDirectory()) return { state: 'uncertain', reason: 'target-not-dir' };
    return { state: 'present' };
  }

  async _snapshotDeleteIntact(instanceId, snapshotId, row, dir) {
    try {
      for (const name of [META_FILE, MANIFEST_FILE]) {
        const st = await fsp.lstat(path.join(dir, name));
        if (!st.isFile() || st.nlink !== 1) return false;
      }
      const meta = await readMeta(dir);
      if (meta.id !== snapshotId || meta.instanceId !== instanceId || !row.manifestSha256 || !meta.manifest?.manifestHash) return false;
      const data = await verifySnapshotData(dir, { sample: null });
      if (!data.ok || data.compressedSha256 !== row.manifestSha256 || data.manifestHash !== meta.manifest.manifestHash) return false;
      if (row.totalFiles != null && data.fileCount !== Number(row.totalFiles)) return false;
      return true;
    } catch {
      return false;
    }
  }

  async _recoverDeletingSnapshot(instanceId, snapshotId, row, layout, dir) {
    const pathState = this._snapshotPathState(layout, dir);
    if (pathState.state === 'absent') {
      const casDeleted = this.repo.casSnapshotState(instanceId, snapshotId, 'deleting', {
        state: 'deleted', deletedAtMs: this.now(), errorCode: null, errorMessage: null,
      });
      if (!casDeleted) throw STORAGE_ERRORS.SNAPSHOT_DELETE_CAS_FAILED({ snapshotId, expectedState: 'deleting', reason: 'mark-deleted' });
      this.emit('storage.snapshot.deleted', { snapshotId, worldId: row.worldId, recovered: true }, instanceId);
      return { deleted: true, recovered: true };
    }
    if (pathState.state === 'present' && await this._snapshotDeleteIntact(instanceId, snapshotId, row, dir)) {
      const casReady = this.repo.casSnapshotState(instanceId, snapshotId, 'deleting', {
        state: 'ready', errorCode: null, errorMessage: null,
      });
      if (!casReady) throw STORAGE_ERRORS.SNAPSHOT_DELETE_CAS_FAILED({ snapshotId, expectedState: 'deleting', reason: 'restore-ready' });
      return { restoredReady: true };
    }
    const casFailed = this.repo.casSnapshotState(instanceId, snapshotId, 'deleting', {
      state: 'failed',
      errorCode: 'STORAGE_SNAPSHOT_DELETE_PARTIAL',
      errorMessage: `Delete failed or tree uncertain (${pathState.reason ?? 'partial-tree'}); explicit recovery required`,
    });
    if (!casFailed) throw STORAGE_ERRORS.SNAPSHOT_DELETE_CAS_FAILED({ snapshotId, expectedState: 'deleting', reason: 'mark-failed' });
    throw STORAGE_ERRORS.SNAPSHOT_DELETE_RECOVERY_REQUIRED({ snapshotId, state: 'failed', reason: pathState.reason ?? 'partial-or-uncertain-tree' });
  }

  async remove(instanceId, snapshotId, { force = false } = {}) {
    assertSnapshotId(snapshotId);
    return this.#withRemovalLock(instanceId, remove => remove(snapshotId, force));
  }

  async removeScheduled(instanceId, select, authorize) {
    return this.#withRemovalLock(instanceId, async remove => {
      authorize();
      // Resolve the entire reviewed list under the same lock as every CAS.
      // Never recompute a new set of candidates after a partial failure.
      const { worldId, targets } = select();
      const deletedIds = [], skipped = [];
      for (const expected of targets) {
        authorize();
        const snapshotId = expected.id;
        try {
          await remove(snapshotId, false, expected);
          deletedIds.push(snapshotId);
        } catch (error) {
          const code = CLEANUP_SKIP_CODES.has(error?.code) ? error.code : 'STORAGE_SNAPSHOT_DELETE_FAILED';
          skipped.push({ snapshotId, code });
        }
      }
      return { worldId, deletedIds, skipped };
    });
  }

  async #withRemovalLock(instanceId, work) {
    const { layout } = this.layoutFor(instanceId);
    // Serialize the deletion transition/recovery with snapshot creation; CAS is
    // still used for every state transition so we never overwrite a concurrent change.
    const lock = acquireLock(path.join(layout.locks, 'snapshot.lock'), { purpose: 'snapshot-delete', now: this.now() });
    const remove = async (snapshotId, force, expected) => {
      let row = this.repo.getSnapshot(instanceId, snapshotId);
      if (expected && (row.kind !== 'scheduled' || row.state !== 'ready' || row.instanceId !== instanceId ||
          Object.keys(expected).some(key => row[key] !== expected[key]))) {
        throw STORAGE_ERRORS.RETENTION_STALE();
      }
      if (row.state === 'deleted') throw STORAGE_ERRORS.INVALID_SNAPSHOT('快照已删除', { snapshotId });
      const dir = snapshotDir(layout, snapshotId);

      // Restart-idempotence: an interrupted delete leaves state=deleting. Recover
      // it from the actual tree: absent => finish deleted; intact => ready; partial
      // => explicit failed + typed recovery error (never fake ready/deleted).
      if (row.state === 'deleting') {
        const recovered = await this._recoverDeletingSnapshot(instanceId, snapshotId, row, layout, dir);
        if (recovered.deleted) return recovered;
        row = this.repo.getSnapshot(instanceId, snapshotId);
      }
      if (row.state === 'failed' && row.errorCode === 'STORAGE_SNAPSHOT_DELETE_PARTIAL') {
        throw STORAGE_ERRORS.SNAPSHOT_DELETE_RECOVERY_REQUIRED({
          snapshotId, state: 'failed', errorCode: row.errorCode, reason: 'existing-delete-recovery-required',
        });
      }
      if (row.state !== 'ready') throw STORAGE_ERRORS.INVALID_SNAPSHOT('快照尚不可删除', { snapshotId, state: row.state });

      if (!force) {
        const protection = this.deletionProtections(instanceId, [row]).get(snapshotId);
        if (protection) throw STORAGE_ERRORS.SNAPSHOT_PROTECTED({ snapshotId, ...protection });
      }

      const casDeleting = this.repo.casSnapshotState(instanceId, snapshotId, 'ready', {
        state: 'deleting',
        errorCode: 'STORAGE_SNAPSHOT_DELETE_IN_PROGRESS',
        errorMessage: 'Snapshot deletion started',
      });
      if (!casDeleting) throw STORAGE_ERRORS.SNAPSHOT_DELETE_CAS_FAILED({ snapshotId, expectedState: 'ready', reason: 'start-delete' });

      const failDelete = async (cause) => {
        const pathState = this._snapshotPathState(layout, dir);
        if (pathState.state === 'present' && await this._snapshotDeleteIntact(instanceId, snapshotId, row, dir)) {
          const casReady = this.repo.casSnapshotState(instanceId, snapshotId, 'deleting', {
            state: 'ready', errorCode: null, errorMessage: null,
          });
          if (!casReady) throw STORAGE_ERRORS.SNAPSHOT_DELETE_CAS_FAILED({ snapshotId, expectedState: 'deleting', reason: 'restore-ready' });
          throw STORAGE_ERRORS.SNAPSHOT_DELETE_FAILED_RESTORED({
            snapshotId, state: 'ready', causeCode: cause?.code ?? null, causeMessage: String(cause?.message ?? cause),
          });
        }
        const casFailed = this.repo.casSnapshotState(instanceId, snapshotId, 'deleting', {
          state: 'failed',
          errorCode: 'STORAGE_SNAPSHOT_DELETE_PARTIAL',
          errorMessage: String(cause?.message ?? cause),
        });
        if (!casFailed) throw STORAGE_ERRORS.SNAPSHOT_DELETE_CAS_FAILED({ snapshotId, expectedState: 'deleting', reason: 'mark-failed' });
        throw STORAGE_ERRORS.SNAPSHOT_DELETE_RECOVERY_REQUIRED({
          snapshotId, state: 'failed', reason: pathState.reason ?? 'partial-or-uncertain-tree',
          causeCode: cause?.code ?? null,
        });
      };
      try {
        const safety = this._snapshotPathState(layout, dir);
        if (safety.state !== 'present') throw Object.assign(new Error(`snapshot path ${safety.state}/${safety.reason ?? ''}`), { code: 'SNAPSHOT_PATH_UNSAFE' });
        assertRealPathInside(layout.backups, dir, { label: 'snapshot-delete' });
        await fsp.rm(dir, { recursive: true, force: true });
        // Trust only a true ENOENT absence after rm; EACCES/dangling symlink is not absent.
        const after = this._snapshotPathState(layout, dir);
        if (after.state !== 'absent') {
          const error = Object.assign(new Error(`post-rm path is ${after.state}/${after.reason ?? ''}`), { code: 'SNAPSHOT_DELETE_NOT_ABSENT' });
          await failDelete(error);
        }
      } catch (error) {
        if (error?.code === 'STORAGE_SNAPSHOT_DELETE_RECOVERY_REQUIRED' || error?.code === 'STORAGE_SNAPSHOT_DELETE_FAILED_RESTORED' || error?.code === 'STORAGE_SNAPSHOT_DELETE_CAS_FAILED') throw error;
        await failDelete(error);
      }

      const casDeleted = this.repo.casSnapshotState(instanceId, snapshotId, 'deleting', {
        state: 'deleted', deletedAtMs: this.now(), errorCode: null, errorMessage: null,
      });
      if (!casDeleted) throw STORAGE_ERRORS.SNAPSHOT_DELETE_CAS_FAILED({ snapshotId, expectedState: 'deleting', reason: 'mark-deleted' });
      this.emit('storage.snapshot.deleted', { snapshotId, worldId: row.worldId }, instanceId);
      return { deleted: true, snapshotId };
    };
    try {
      return await work(remove);
    } finally {
      lock.release();
    }
  }

  /** 从磁盘 meta.json 重建索引（临时内存仓储/DB 损坏恢复用；只读 meta，不扫世界）。 */
  async reindex(instanceId) {
    const { layout } = this.layoutFor(instanceId);
    if (!fs.existsSync(layout.backups)) return { indexed: 0 };
    let indexed = 0;
    for (const ent of await fsp.readdir(layout.backups, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.staging-')) continue;
      if (!/^[0-9a-f-]{36}$/i.test(ent.name)) continue;
      try {
        const meta = await readMeta(path.join(layout.backups, ent.name));
        const exists = this.repo.listSnapshots(instanceId, { limit: 200 }).items.some((s) => s.id === ent.name);
        if (exists) continue;
        this.repo.insertSnapshot({
          id: ent.name,
          instanceId,
          worldId: meta.world?.id ?? null,
          kind: meta.kind ?? 'manual',
          consistency: meta.consistency ?? 'unknown',
          state: 'ready',
          createdAtMs: meta.createdAtMs ?? this.now(),
          completedAtMs: meta.completedAtMs ?? null,
          gameVersion: meta.instance?.gameVersion ?? null,
          coreType: meta.instance?.core?.type ?? null,
          coreVersion: meta.instance?.core?.version ?? null,
          loaderType: meta.instance?.core?.loader ?? null,
          loaderVersion: meta.instance?.core?.loaderVersion ?? null,
          javaRuntimeId: meta.instance?.javaBinding?.runtimeId ?? null,
          javaVendor: meta.instance?.javaBinding?.vendor ?? null,
          javaBuild: meta.instance?.javaBinding?.build ?? null,
          javaArch: meta.instance?.javaBinding?.arch ?? null,
          javaVerified: meta.instance?.javaBinding?.verified ?? null,
          serverJarSha256: null,
          manifestFormat: meta.manifest?.format ?? 1,
          manifestPath: meta.manifest?.file ?? null,
          manifestSha256: meta.manifest?.sha256 ?? null,
          totalFiles: meta.manifest?.fileCount ?? 0,
          totalBytes: meta.manifest?.totalBytes ?? 0,
          cloneUsed: meta.cloneUsed ? 1 : 0,
          errorCode: null,
          errorMessage: null,
          parentSnapshotId: null,
          warningsJson: JSON.stringify(meta.warnings ?? []),
        });
        indexed++;
      } catch {
        /* 单个损坏快照不影响其它索引 */
      }
    }
    return { indexed };
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
}
