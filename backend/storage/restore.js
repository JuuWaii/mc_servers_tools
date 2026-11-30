// 恢复：默认停机 → 先做 pre-restore 快照 → 校验 hash/空间/版本 → staging 完整复制并校验
// → 原子替换目标世界目录（rename），失败回滚原世界。跨版本/降级默认要求沙箱 + 显式确认。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { STORAGE_ERRORS } from './errors.js';

const KNOWN_CORES = new Set(['vanilla', 'paper', 'purpur', 'folia', 'fabric', 'forge', 'neoforge']);
const MC_VERSION_RE = /^\d+\.\d+(\.\d+)?$/;
import { snapshotDir, removeDirSafe, assertRealPathInside } from './paths.js';
import { copyTreePortable } from './copy.js';
import { readMeta, readManifest, verifySnapshotData, canonicalManifestHash, fsyncDir } from './manifest.js';
import { uuidv7 } from '../core/ids.js';

export class RestoreService {
  constructor({ repo, runtime, snapshots, events = null, uuid = uuidv7, now = Date.now }) {
    this.repo = repo;
    this.runtime = runtime;
    this.snapshots = snapshots;
    this.events = events;
    this.uuid = uuid;
    this.now = now;
  }

  emit(topic, data, instanceId) {
    try {
      this.events?.publish?.(topic, data, { instanceId });
    } catch {
      /* 事件失败不破坏恢复 */
    }
  }

  /** 版本兼容检查：同 game/core/coreVersion/loader/loaderVersion 视为兼容；降级/跨版本要求显式确认或沙箱。 */
  versionCompatibility(snapshotRow, meta, instance, currentWorld) {
    const differences = [];
    const warnings = [];
    const snap = meta?.instance ?? {};
    // Immutable snapshot meta is authoritative for the snapshot, but a disagreement
    // with the DB row is itself unsafe (silent drift); do not pick one side silently.
    const metaRowPairs = [
      ['snapshot.meta.gameVersion', snap.gameVersion, snapshotRow.gameVersion],
      ['snapshot.meta.core.type', snap.core?.type, snapshotRow.coreType],
      ['snapshot.meta.core.version', snap.core?.version, snapshotRow.coreVersion],
      ['snapshot.meta.core.loader', snap.core?.loader, snapshotRow.loaderType],
      ['snapshot.meta.core.loaderVersion', snap.core?.loaderVersion, snapshotRow.loaderVersion],
    ];
    for (const [field, metaValue, rowValue] of metaRowPairs) {
      if (metaValue != null && rowValue != null && String(metaValue) !== String(rowValue)) {
        differences.push({ field, kind: 'meta-row-disagreement', snapshot: metaValue, row: rowValue });
      }
    }
    const gameVersion = snap.gameVersion ?? snapshotRow.gameVersion ?? null;
    const instanceGame = instance.mcVersion ?? null;
    const gameInvalid = !gameVersion || !MC_VERSION_RE.test(String(gameVersion));
    const instanceGameInvalid = !instanceGame || !MC_VERSION_RE.test(String(instanceGame));
    if (gameInvalid || instanceGameInvalid) {
      differences.push({ field: 'gameVersion', kind: 'missing-or-unknown-provenance', snapshot: gameVersion, instance: instanceGame });
    } else if (String(gameVersion) !== String(instanceGame)) {
      differences.push({ field: 'gameVersion', snapshot: gameVersion, instance: instanceGame });
    }

    const coreType = snap.core?.type ?? snapshotRow.coreType ?? null;
    const instCore = instance.core?.type ?? instance.core ?? null;
    const knownCore = (value) => typeof value === 'string' && KNOWN_CORES.has(value.trim().toLowerCase());
    const coreInvalid = !coreType || !knownCore(coreType);
    const instanceCoreInvalid = !instCore || !knownCore(instCore);
    if (coreInvalid || instanceCoreInvalid) {
      differences.push({ field: 'core.type', kind: 'missing-or-unknown-provenance', snapshot: coreType, instance: instCore });
    } else if (String(coreType).toLowerCase() !== String(instCore).toLowerCase()) {
      differences.push({ field: 'core.type', snapshot: coreType, instance: instCore });
    }

    const loaderType = snap.core?.loader ?? snapshotRow.loaderType ?? null;
    const loaderVersion = snap.core?.loaderVersion ?? snapshotRow.loaderVersion ?? null;
    const coreVersion = snap.core?.version ?? snapshotRow.coreVersion ?? null;
    const javaRuntimeId = snap.javaBinding?.runtimeId ?? snapshotRow.javaRuntimeId ?? null;

    // Core version: compare only when both sides have it. Missing on one side is a
    // caveat (official Paper instance DTO may omit core.version), not a hard reject;
    // this preserves genuine same-game/core restore. Existing both-null remains caveat.
    const instCoreVersion = instance.core?.version ?? instance.coreVersion ?? null;
    if (coreVersion != null && instCoreVersion != null) {
      if (String(coreVersion) !== String(instCoreVersion)) {
        differences.push({ field: 'core.version', snapshot: coreVersion, instance: instCoreVersion, kind: 'core-version-mismatch' });
      }
    } else {
      warnings.push({
        field: 'core.version', kind: 'missing-provenance', caveat: true,
        snapshot: coreVersion ?? null, instance: instCoreVersion ?? null,
      });
    }

    // Loader normalization: absent loader is valid only for non-loader cores
    // (vanilla/paper/...). For fabric/forge/neoforge (or unknown core), absent
    // loader/version is missing provenance and must not be silently treated equal.
    const instLoader = instance.core?.loader ?? instance.loader ?? null;
    const instLoaderVersion = instance.core?.loaderVersion ?? instance.loaderVersion ?? null;
    const normalize = (core, loader, version) => {
      const c = typeof core === 'string' ? core.trim().toLowerCase() : null;
      const l = typeof loader === 'string' && loader.trim() ? loader.trim().toLowerCase() : null;
      const v = typeof version === 'string' && version.trim() ? version.trim() : null;
      const noLoaderCore = c === 'vanilla' || c === 'paper' || c === 'purpur' || c === 'folia' || c === 'spigot' || c === 'bukkit';
      if (!l) return noLoaderCore
        ? { core: c, loader: null, version: null, provenance: 'not-applicable', unsafe: false }
        : { core: c, loader: null, version: null, provenance: 'missing-loader', unsafe: true };
      if (!v) return { core: c, loader: l, version: null, provenance: 'missing-loader-version', unsafe: true };
      return { core: c, loader: l, version: v, provenance: 'declared', unsafe: false };
    };
    const snapLoader = normalize(coreType, loaderType, loaderVersion);
    const instLoaderNorm = normalize(instCore, instLoader, instLoaderVersion);
    if (snapLoader.loader !== instLoaderNorm.loader) {
      differences.push({
        field: 'core.loader', snapshot: snapLoader.loader, instance: instLoaderNorm.loader,
        kind: snapLoader.unsafe || instLoaderNorm.unsafe ? 'missing-provenance' : 'loader-mismatch',
      });
    } else if (snapLoader.loader) {
      if (snapLoader.version !== instLoaderNorm.version || snapLoader.unsafe || instLoaderNorm.unsafe) {
        differences.push({
          field: 'core.loaderVersion', snapshot: snapLoader.version, instance: instLoaderNorm.version,
          kind: snapLoader.unsafe || instLoaderNorm.unsafe ? 'missing-provenance' : 'loader-version-mismatch',
        });
      }
    } else if (snapLoader.unsafe || instLoaderNorm.unsafe) {
      // Both absent, but the core requires/unknown loader provenance.
      differences.push({
        field: 'core.loader', snapshot: null, instance: null, kind: 'missing-provenance',
      });
    }
    if (javaRuntimeId && instance.javaBinding?.runtimeId && javaRuntimeId !== instance.javaBinding.runtimeId) {
      differences.push({ field: 'javaRuntimeId', snapshot: javaRuntimeId, instance: instance.javaBinding.runtimeId });
    }
    const snapDataVersion = Number(meta?.world?.dataVersion ?? 0) || null;
    const curDataVersion = Number(currentWorld?.dataVersion ?? 0) || null;
    const downgrade = Boolean(snapDataVersion && curDataVersion && snapDataVersion < curDataVersion);
    if (downgrade) differences.push({ field: 'world.dataVersion', snapshot: snapDataVersion, instance: curDataVersion, kind: 'downgrade' });
    return { compatible: differences.length === 0, differences, warnings, downgrade };
  }

  /**
   * Synchronous preflight for HTTP routing: validates version/core/loader/java
   * compatibility before an operation (or any write) is created. Production
   * mismatch is a hard reject even with confirmVersionChange; sandbox may proceed
   * only with explicit confirmation. The restore itself re-checks to avoid TOCTOU.
   */
  async preflight(instanceId, options = {}) {
    const mode = options.mode ?? 'production';
    const confirmVersionChange = options.confirmVersionChange === true;
    if (mode !== 'production' && mode !== 'sandbox') throw STORAGE_ERRORS.CONFIG_INVALID(`未知恢复模式：${mode}`);
    const instance = this.snapshots.instance(instanceId);
    const { row } = this.snapshots.get(instanceId, options.snapshotId);
    const world = this.repo.getWorld(instanceId, row.worldId);
    const { layout } = this.snapshots.layoutFor(instanceId);
    const meta = await readMeta(snapshotDir(layout, options.snapshotId));
    const compat = this.versionCompatibility(row, meta, instance, world);
    const sandboxConfirmed = mode === 'sandbox' && confirmVersionChange;
    if (!compat.compatible && !sandboxConfirmed) {
      throw STORAGE_ERRORS.RESTORE_VERSION_INCOMPATIBLE({
        instanceId, snapshotId: options.snapshotId, differences: compat.differences, downgrade: compat.downgrade,
        mode, productionConfirmationRejected: mode === 'production' && confirmVersionChange,
      });
    }
    return { compat, mode };
  }

  /**
   * @param {string} instanceId
   * @param {{snapshotId: string, mode?: 'production'|'sandbox', targetWorldId?: string|null,
   *          confirmVersionChange?: boolean (sandbox-only; production mismatch is hard-rejected),
   *          preRestoreSnapshot?: boolean, stopTimeoutMs?: number,
   *          verifySample?: number|null, operationId?: string}} options
   */
  async restore(instanceId, options = {}) {
    const {
      snapshotId,
      mode = 'production',
      confirmVersionChange = false,
      preRestoreSnapshot = true,
      stopTimeoutMs = 120_000,
      verifySample = null,
      signal = null,
      onProgress = null,
    } = options;
    const progress = (phase, extra = {}) => {
      try {
        onProgress?.({ phase, done: 0, total: 1, bytes: 0, ...extra });
      } catch {
        /* 进度回调失败不影响恢复 */
      }
    };
    const operationId = options.operationId ?? this.uuid();
    if (mode !== 'production' && mode !== 'sandbox') throw STORAGE_ERRORS.CONFIG_INVALID(`未知恢复模式：${mode}`);
    const instance = this.snapshots.instance(instanceId);
    const { row } = this.snapshots.get(instanceId, snapshotId);
    const world = this.repo.getWorld(instanceId, row.worldId);
    const { layout } = this.snapshots.layoutFor(instanceId);
    const dir = snapshotDir(layout, snapshotId);
    const meta = await readMeta(dir);
    const compat = this.versionCompatibility(row, meta, instance, world);
    // Production restore is destructive: cross-version/core/loader mismatch is a
    // hard reject even if a caller sends confirmVersionChange. Only the isolated
    // sandbox target may proceed, and only with an explicit confirmation.
    const sandboxConfirmed = mode === 'sandbox' && confirmVersionChange === true;
    if (!compat.compatible && !sandboxConfirmed) {
      throw STORAGE_ERRORS.RESTORE_VERSION_INCOMPATIBLE({
        instanceId, snapshotId, differences: compat.differences, downgrade: compat.downgrade,
        mode, productionConfirmationRejected: mode === 'production' && confirmVersionChange === true,
      });
    }
    const jobId = this.uuid();
    let job = this.repo.insertRestoreJob({
      id: jobId,
      instanceId,
      snapshotId,
      targetWorldId: row.worldId,
      mode,
      state: 'running',
      preRestoreSnapshotId: null,
      startedAtMs: this.now(),
      finishedAtMs: null,
      checksJson: null,
      errorCode: null,
      errorMessage: null,
    });
    progress('verify');
    this.emit('storage.restore.progress', { operationId, jobId, snapshotId, progress: { phase: 'verify', done: 0, total: 1, bytes: 0 } }, instanceId);
    try {
      // 恢复前完整性校验（默认全量；沙箱/大世界可抽样）
      const verified = await verifySnapshotData(dir, { sample: verifySample, signal });
      if (!verified.ok) throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ snapshotId, missing: verified.missing.slice(0, 20), mismatches: verified.mismatches.slice(0, 20) });

      if (mode === 'sandbox') {
        const sandboxDir = path.join(layout.sandbox, jobId);
        removeDirSafe(sandboxDir, { allowedRoots: [layout.sandbox] });
        await copyTreePortable(path.join(dir, 'data'), path.join(sandboxDir, 'data'), { signal });
        job = this.repo.updateRestoreJob(instanceId, jobId, {
          state: 'done',
          finishedAtMs: this.now(),
          checksJson: JSON.stringify({ verified: verified.checkedCount, sandboxDir, compat }),
        });
        this.emit('storage.restore.completed', { operationId, jobId, snapshotId, state: 'done', mode, sandboxDir }, instanceId);
        return { job, sandboxDir, compat };
      }

      // 本 slice：production restore 必须已 stopped，由用户显式 stop；不自动 stop
      if (this.runtime.isRunning?.(instanceId)) {
        throw STORAGE_ERRORS.INSTANCE_RUNNING({ instanceId, hint: '请先显式停止实例（stop），再执行恢复' });
      }
      // 先保存当前状态（pre-restore 快照）
      let preRestore = null;
      progress('pre_restore');
      if (preRestoreSnapshot) {
        preRestore = await this.snapshots.create(instanceId, { worldId: row.worldId, kind: 'pre_restore', mode: 'stopped', clone: true, signal });
        job = this.repo.updateRestoreJob(instanceId, jobId, { preRestoreSnapshotId: preRestore?.id ?? null });
      }

      const worldRelPath = world.relPath;
      const worldAbs = path.join(instance.rootDir, worldRelPath);
      assertRealPathInside(instance.rootDir, worldAbs, { label: 'restore-world' });
      const staging = path.join(layout.base, `restore-staging-${jobId}`);
      const stagingData = path.join(staging, 'data');
      removeDirSafe(staging, { allowedRoots: [layout.base] });
      this.emit('storage.restore.progress', { operationId, jobId, snapshotId, progress: { phase: 'copy', done: 0, total: 1, bytes: 0 } }, instanceId);
      progress('copy');
      const copied = await copyTreePortable(path.join(dir, 'data'), stagingData, { signal });

      // 复制后再次校验：staging 的清单 hash 必须与快照 manifest 一致
      const stagingManifestHash = canonicalManifestHash(copied.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })));
      const snapshotManifest = await readManifest(dir);
      if (stagingManifestHash !== snapshotManifest.manifestHash) {
        throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ snapshotId, reason: 'staging-manifest-mismatch' });
      }

      progress('swap');
      fs.mkdirSync(path.dirname(worldAbs), { recursive: true });
      const worldExists = fs.existsSync(worldAbs);
      const oldDir = `${worldAbs}.old-${jobId}`;
      let swapped = false;
      try {
        if (worldExists) fs.renameSync(worldAbs, oldDir);
        fs.renameSync(stagingData, worldAbs);
        swapped = true;
        await fsyncDir(path.dirname(worldAbs));
      } catch (error) {
        // 回滚：目标世界目录必须恢复
        try {
          if (swapped && fs.existsSync(worldAbs)) fs.renameSync(worldAbs, stagingData);
          if (fs.existsSync(oldDir) && !fs.existsSync(worldAbs)) fs.renameSync(oldDir, worldAbs);
        } catch {
          /* 回滚失败：保留现场并在错误里说明 */
        }
        throw STORAGE_ERRORS.RESTORE_FAILED('恢复替换失败，已尝试回滚原世界', { instanceId, snapshotId, cause: String(error?.message ?? error), worldAbs });
      }
      await fsp.rm(staging, { recursive: true, force: true });
      job = this.repo.updateRestoreJob(instanceId, jobId, {
        state: 'done',
        finishedAtMs: this.now(),
        checksJson: JSON.stringify({
          verified: verified.checkedCount,
          manifestHash: snapshotManifest.manifestHash,
          compat,
          preRestoreSnapshotId: preRestore?.id ?? null,
          oldWorldDir: oldDir,
        }),
      });
      this.emit('storage.restore.completed', { operationId, jobId, snapshotId, state: 'done', mode, preRestoreSnapshotId: preRestore?.id ?? null }, instanceId);
      return { job, oldWorldDir: oldDir, preRestoreSnapshotId: preRestore?.id ?? null, compat };
    } catch (error) {
      try {
        job = this.repo.updateRestoreJob(instanceId, jobId, {
          state: 'failed',
          finishedAtMs: this.now(),
          errorCode: error?.code ?? 'STORAGE_RESTORE_FAILED',
          errorMessage: String(error?.message ?? error),
        });
      } catch {
        /* 索引失败不覆盖原错误 */
      }
      this.emit('storage.restore.completed', { operationId, jobId, snapshotId, state: 'failed', error: { code: error?.code ?? 'STORAGE_RESTORE_FAILED', message: String(error?.message ?? error) } }, instanceId);
      throw error;
    }
  }
}
