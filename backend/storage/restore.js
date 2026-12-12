// 恢复：默认停机 → 先做 pre-restore 快照 → 校验 hash/空间/版本 → staging 完整复制并校验
// → 原子替换目标世界目录（rename），失败回滚原世界。跨版本/降级默认要求沙箱 + 显式确认。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { STORAGE_ERRORS } from './errors.js';
import { checkQuota, sameVolume } from './paths.js';
import { copyTreePortable, scanTreeAsync } from './copy.js';
import { MANIFEST_FILE, readManifest, verifySnapshotData, fsyncDir } from './manifest.js';
import { readWorldMeta } from './worlds.js';
import { uuidv7 } from '../core/ids.js';
import { captureIntent, directoryIdentity, publishSwap, swapPaths, treeDigest, verifyAndSyncTree } from './restore-swap.js';
import { convergeRestoreSwap, finishPublishedRestore, legacyArchivePaths, markRestoreUncertain, recoverRestores } from './restore-recovery.js';

const KNOWN_CORES = new Set(['vanilla', 'paper', 'purpur', 'folia', 'fabric', 'forge', 'neoforge']);
const MC_VERSION_RE = /^\d+\.\d+(\.\d+)?$/;
const publicLabel = (value) => typeof value === 'string' && !/[\\/\x00-\x1f\x7f]/.test(value) ? value.slice(0, 120) : null;
const publicVersion = (value) => Number.isSafeInteger(value) || (typeof value === 'string' && /^[a-z0-9._+-]{1,100}$/i.test(value)) ? value : null;

function publicCore(type, version, loader, loaderVersion) {
  return { type: publicVersion(type), version: publicVersion(version), loader: publicVersion(loader), loaderVersion: publicVersion(loaderVersion) };
}

function publicDifference({ field, kind, snapshot, instance }) {
  return { field, kind: kind ?? null, source: field === 'javaRuntimeId' ? null : publicVersion(snapshot), target: field === 'javaRuntimeId' ? null : publicVersion(instance) };
}

function stopRequired(runtime, instanceId) {
  return Boolean(runtime.isRunning?.(instanceId) ||
    (runtime.isRestoreStopped && !runtime.isRestoreStopped(instanceId)));
}

export class RestoreService {
  constructor({ repo, runtime, snapshots, events = null, uuid = uuidv7, now = Date.now,
    statfsSync = fs.statfsSync, quotaMarginBytes, restoreCopy = copyTreePortable,
    restoreRename = fs.renameSync, restoreSyncDir = fsyncDir }) {
    this.repo = repo;
    this.runtime = runtime;
    this.snapshots = snapshots;
    this.events = events;
    this.uuid = uuid;
    this.now = now;
    this.copy = restoreCopy;
    this.io = { rename: restoreRename, syncDir: restoreSyncDir };
    this.quota = { marginBytes: quotaMarginBytes, statfsSync };
  }

  assertAvailable(instanceId, mode, world) {
    if (mode === 'production') {
      const pending = this.repo.pendingProductionRestore(instanceId);
      if (pending) throw STORAGE_ERRORS.RESTORE_RECOVERY_REQUIRED({ jobId: pending.id });
    }
    if (legacyArchivePaths(this.repo, instanceId).has(world.relPath)) throw STORAGE_ERRORS.INVALID_WORLD('该目录是保留的旧世界副本。');
  }

  assertStopped(instanceId) {
    if (stopRequired(this.runtime, instanceId)) {
      throw STORAGE_ERRORS.INSTANCE_RUNNING({ instanceId, hint: '请先证明实例已停止，再执行恢复。' });
    }
  }

  recover(withInstanceLock) {
    return recoverRestores({ repo: this.repo, runtime: this.runtime, io: this.io, now: this.now, withInstanceLock });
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

  inspectTarget(instance, world, snapshotId) {
    try {
      const paths = swapPaths(instance.rootDir, world.relPath, snapshotId);
      const parent = directoryIdentity(paths.parent);
      const identity = directoryIdentity(paths.world);
      if (!parent || (identity && parent[0] !== identity[0])) throw new Error('unsafe world volume');
      if (!identity) return { paths, parent, identity, live: null, level: null };
      const levelPath = path.join(paths.world, 'level.dat');
      const before = fs.lstatSync(levelPath, { bigint: true });
      const live = readWorldMeta(paths.world);
      const after = fs.lstatSync(levelPath, { bigint: true });
      if (before.ino !== after.ino || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
          JSON.stringify(directoryIdentity(paths.world)) !== JSON.stringify(identity)) throw new Error('world changed');
      const level = [String(after.ino), String(after.mtimeNs), String(after.ctimeNs), live.fingerprint];
      return { paths, parent, identity, live, level };
    } catch {
      throw STORAGE_ERRORS.RESTORE_TARGET_UNAVAILABLE();
    }
  }

  async restoreSource(instanceId, row) {
    try {
      const { meta, dir } = await this.snapshots.readStoredMeta(instanceId, row.id);
      if (!meta || typeof meta !== 'object' || Array.isArray(meta) ||
          (meta.id != null && meta.id !== row.id) || (meta.instanceId != null && meta.instanceId !== instanceId) ||
          (meta.world?.id != null && meta.world.id !== row.worldId) ||
          (meta.manifest?.sha256 != null && meta.manifest.sha256 !== row.manifestSha256)) throw new Error('snapshot identity mismatch');
      const manifest = fs.lstatSync(path.join(dir, MANIFEST_FILE));
      if (!manifest.isFile() || manifest.nlink !== 1 || !directoryIdentity(path.join(dir, 'data'))) {
        throw new Error('backup files unavailable');
      }
      return { meta, dir };
    } catch {
      throw STORAGE_ERRORS.INVALID_SNAPSHOT('无法读取这份备份或校验清单，请刷新历史，或选择另一份备份。');
    }
  }

  restoreRevision(row, instance, world, meta, target) {
    return createHash('sha256').update(JSON.stringify([
      row.instanceId, row.id, row.manifestSha256, meta, world.id, world.relPath,
      instance.mcVersion, instance.core, instance.coreVersion, instance.loader, instance.loaderVersion,
      instance.javaBinding?.runtimeId, target.parent, target.identity, target.level,
    ])).digest('hex');
  }

  async reviewSpace(row, dir, target) {
    const parent = target.paths.parent;
    const backupVolume = path.dirname(dir);
    if (!Number.isSafeInteger(row.totalBytes) || row.totalBytes < 0) throw new Error('backup size unavailable');
    const stage = checkQuota(parent, row.totalBytes, this.quota);
    let protection = null;
    if (target.identity) {
      const { entries } = await scanTreeAsync(target.paths.world);
      const bytes = entries.reduce((size, entry) => size + (entry.kind === 'file' ? entry.size : 0), 0);
      protection = checkQuota(backupVolume, bytes, {
        marginBytes: this.snapshots.quotaMarginBytes, statfsSync: this.snapshots.statfsSync,
      });
    }
    if (protection && sameVolume(parent, backupVolume)) {
      const requiredBytes = Math.max(protection.required, stage.required + protection.estimated);
      const availableBytes = Math.min(stage.avail, protection.avail);
      return { stage: { requiredBytes, availableBytes }, protection: null, shared: true, enough: availableBytes >= requiredBytes };
    }
    const summary = ({ required, avail }) => ({ requiredBytes: required, availableBytes: avail });
    return { stage: summary(stage), protection: protection ? summary(protection) : null, shared: false, enough: stage.ok && (!protection || protection.ok) };
  }

  async review(instanceId, snapshotId, { canOperate = true } = {}) {
    const instance = this.snapshots.instance(instanceId);
    const { row } = this.snapshots.get(instanceId, snapshotId);
    const world = this.repo.getWorld(instanceId, row.worldId);
    const blockers = [];
    const mustStop = stopRequired(this.runtime, instanceId);
    if (!canOperate) blockers.push('permission');
    if (mustStop) blockers.push('stop');
    try { this.assertAvailable(instanceId, 'production', world); }
    catch (error) { blockers.push(error.code === 'STORAGE_RESTORE_RECOVERY_REQUIRED' ? 'pending' : 'target'); }

    let source;
    try { source = await this.restoreSource(instanceId, row); }
    catch { blockers.push('backup'); }
    let target;
    if (!blockers.includes('pending') && !blockers.includes('target')) {
      try { target = this.inspectTarget(instance, world, row.id); }
      catch { blockers.push('target'); }
    }
    const meta = source?.meta;
    const capture = this.snapshots.historyFieldsFromMeta(row, meta);
    const compat = source ? this.versionCompatibility(row, meta, instance, target?.live) : null;
    if (compat && !compat.compatible) blockers.push('incompatible');

    let space = null;
    if (source && target && !mustStop && canOperate) {
      try {
        space = await this.reviewSpace(row, source.dir, target);
        if (!space.enough) blockers.push('space');
      } catch { blockers.push('space-unknown'); }
    }
    const ready = blockers.length === 0;
    const capturedAtMs = capture.source === 'imported' ? meta.sourceCreatedAtMs : row.createdAtMs;
    return {
      backupId: row.id,
      source: {
        name: publicLabel(capture.world?.levelName) ?? publicLabel(capture.source === 'imported' ? null : capture.world?.relPath?.split('/').at(-1)),
        createdAtMs: Number.isSafeInteger(capturedAtMs) && capturedAtMs > 0 ? capturedAtMs : null,
        importedAtMs: capture.source === 'imported' ? row.createdAtMs : null,
        worldVersion: publicVersion(capture.world?.versionName),
        dataVersion: publicVersion(capture.world?.dataVersion),
        gameVersion: publicVersion(meta?.instance?.gameVersion ?? row.gameVersion),
        core: publicCore(meta?.instance?.core?.type ?? row.coreType, meta?.instance?.core?.version ?? row.coreVersion,
          meta?.instance?.core?.loader ?? row.loaderType, meta?.instance?.core?.loaderVersion ?? row.loaderVersion),
        sizeBytes: row.totalBytes ?? null,
        fileCount: row.totalFiles ?? null,
      },
      target: {
        worldId: world.id,
        name: publicLabel(target?.live?.levelName) ?? publicLabel(world.relPath.split('/').at(-1)),
        folderName: publicLabel(world.relPath.split('/').at(-1)),
        present: target ? target.identity !== null : null,
        worldVersion: publicVersion(target?.live?.versionName),
        dataVersion: publicVersion(target?.live?.dataVersion),
        gameVersion: publicVersion(instance.mcVersion),
        core: publicCore(instance.core?.type ?? instance.core, instance.core?.version ?? instance.coreVersion,
          instance.core?.loader ?? instance.loader, instance.core?.loaderVersion ?? instance.loaderVersion),
        protectBeforeRestore: target ? target.identity !== null : null,
      },
      differences: compat?.differences.map(publicDifference) ?? [],
      warnings: compat?.warnings.map(publicDifference) ?? [],
      blockers, space, mustStop, canRestore: ready,
      revision: ready ? this.restoreRevision(row, instance, world, meta, target) : null,
    };
  }

  async validateRestore(instanceId, { snapshotId, mode = 'production', confirmVersionChange, expectedRevision } = {}) {
    if (mode !== 'production' && mode !== 'sandbox') throw STORAGE_ERRORS.CONFIG_INVALID(`未知恢复模式：${mode}`);
    const instance = this.snapshots.instance(instanceId);
    const { row } = this.snapshots.get(instanceId, snapshotId);
    const world = this.repo.getWorld(instanceId, row.worldId);
    this.assertAvailable(instanceId, mode, world);
    if (mode === 'production') this.assertStopped(instanceId);
    const { meta, dir } = await this.restoreSource(instanceId, row);
    const target = mode === 'production' ? this.inspectTarget(instance, world, snapshotId) : null;
    const compat = this.versionCompatibility(row, meta, instance, target ? target.live : world);
    if (!compat.compatible && !(mode === 'sandbox' && confirmVersionChange === true)) {
      throw STORAGE_ERRORS.RESTORE_VERSION_INCOMPATIBLE({
        instanceId, snapshotId,
        differences: compat.differences.map(difference => {
          const { field, kind, source, target: current } = publicDifference(difference);
          return { field, kind, snapshot: source, instance: current, row: publicVersion(difference.row) };
        }),
        downgrade: compat.downgrade,
        mode, productionConfirmationRejected: mode === 'production' && confirmVersionChange === true,
      });
    }
    const revision = target ? this.restoreRevision(row, instance, world, meta, target) : null;
    if (expectedRevision && expectedRevision !== revision) throw STORAGE_ERRORS.RESTORE_REVIEW_CHANGED();
    return { instance, row, world, meta, compat, mode, dir, target, revision };
  }

  async preflight(instanceId, options = {}) {
    const { compat, mode } = await this.validateRestore(instanceId, options);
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
      verifySample = null,
      signal = null,
      onProgress = null,
      beginCommit = null,
    } = options;
    const progress = (phase, extra = {}) => {
      try {
        onProgress?.({ phase, done: 0, total: 1, bytes: 0, ...extra });
      } catch {
        /* 进度回调失败不影响恢复 */
      }
    };
    const operationId = options.operationId ?? this.uuid();
    const { instance, row, world, meta, compat, dir, target, revision } =
      await this.validateRestore(instanceId, { snapshotId, mode, confirmVersionChange, expectedRevision: options.expectedRevision });
    const { layout } = this.snapshots.layoutFor(instanceId, { create: mode === 'sandbox' });
    const jobId = this.uuid();
    let job = this.repo.beginRestoreJob({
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
    }, operationId);
    let paths;
    let workspace;
    let workspaceIdentity;
    let intent;
    let swapMayBeJournaled = false;

    const completed = (result, extra) => {
      this.emit('storage.restore.completed', { operationId, jobId, snapshotId, state: result.state, mode, ...extra }, instanceId);
      return { job: result, compat, ...extra };
    };
    const checkCancelled = () => {
      if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED();
    };

    try {
      progress('verify');
      if (verifySample != null && (!Number.isInteger(verifySample) || verifySample < 1 || verifySample > 10000)) {
        throw STORAGE_ERRORS.CONFIG_INVALID('sample 必须为 1..10000 的整数或 null');
      }
      const sample = mode === 'production' ? null : verifySample;
      const verified = await verifySnapshotData(dir, { sample, signal });
      if (!verified.ok) throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ snapshotId, missing: verified.missing.slice(0, 20), mismatches: verified.mismatches.slice(0, 20) });
      const manifest = await readManifest(dir);
      if (manifest.compressedSha256 !== row.manifestSha256 || manifest.compressedSha256 !== verified.compressedSha256) {
        throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ snapshotId, reason: 'manifest-receipt-mismatch' });
      }

      let previous = null;
      let preRestoreSnapshotId = null;
      if (mode === 'production') {
        this.assertStopped(instanceId);
        paths = swapPaths(instance.rootDir, world.relPath, jobId);
        const current = this.inspectTarget(instance, world, snapshotId);
        if (this.restoreRevision(row, instance, world, meta, current) !== revision) throw STORAGE_ERRORS.RESTORE_REVIEW_CHANGED();
        previous = target.identity;
        progress('pre_restore');
        if (preRestoreSnapshot && previous !== null) {
          const preRestore = await this.snapshots.create(instanceId, { worldId: row.worldId, kind: 'pre_restore', mode: 'stopped', clone: true, signal });
          preRestoreSnapshotId = preRestore.id;
          job = this.repo.updateRestoreJob(instanceId, jobId, { preRestoreSnapshotId });
        }
      }

      workspace = paths?.work ?? path.join(fs.realpathSync(instance.rootDir), path.relative(layout.root, layout.sandbox), jobId);
      const parent = path.dirname(workspace);
      if (!directoryIdentity(parent)) throw STORAGE_ERRORS.PATH_ESCAPE({ reason: 'restore-parent-missing' });
      const quota = checkQuota(parent, manifest.totalBytes, this.quota);
      if (!quota.ok) throw STORAGE_ERRORS.QUOTA_EXCEEDED({ ...quota, phase: 'restore-copy' });
      checkCancelled();
      fs.mkdirSync(workspace, { mode: 0o700 });
      workspaceIdentity = directoryIdentity(workspace);
      const candidate = path.join(workspace, 'data');

      progress('copy');
      this.emit('storage.restore.progress', { operationId, jobId, snapshotId, progress: { phase: 'copy', done: 0, total: 1, bytes: 0 } }, instanceId);
      const expectedTree = treeDigest(manifest.entries, candidate);
      const copied = await this.copy(path.join(dir, 'data'), candidate, { signal, onProgress });
      if (treeDigest(copied.entries, candidate) !== expectedTree) {
        throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ snapshotId, reason: 'staging-tree-mismatch' });
      }
      await verifyAndSyncTree(candidate, expectedTree, signal);
      await this.io.syncDir(workspace);
      await this.io.syncDir(parent);
      checkCancelled();

      if (mode === 'sandbox') {
        beginCommit?.();
        job = this.repo.finishRestore(job, {
          state: 'done', finishedAtMs: this.now(), checksJson: JSON.stringify({ verified: manifest.fileCount, sandboxDir: workspace, compat }),
        });
        return completed(job, { sandboxDir: workspace });
      }

      progress('swap');
      checkCancelled();
      this.assertStopped(instanceId);
      const current = this.inspectTarget(instance, world, snapshotId);
      if (this.restoreRevision(row, instance, world, meta, current) !== revision) throw STORAGE_ERRORS.RESTORE_REVIEW_CHANGED();
      intent = captureIntent(paths, world.relPath, expectedTree, previous, {
        verified: manifest.fileCount, manifestHash: manifest.manifestHash, compat, preRestoreSnapshotId,
      });
      beginCommit?.();
      swapMayBeJournaled = true;
      job = this.repo.recordRestoreSwap(job, intent);
      await publishSwap(paths, intent, this.io);
      job = finishPublishedRestore(this.repo, job, paths, intent, this.now);
      return completed(job, { oldWorldDir: intent.previous === null ? null : paths.old, preRestoreSnapshotId });
    } catch (cause) {
      let error = cause?.code === 'ENOSPC' || cause?.code === 'EDQUOT'
        ? STORAGE_ERRORS.QUOTA_EXCEEDED({ phase: 'restore' }) : cause;
      if (swapMayBeJournaled) {
        try {
          job = this.repo.getRestoreJob(instanceId, jobId);
          if (job.state === 'swapping') {
            error = STORAGE_ERRORS.RESTORE_FAILED('未完成发布，已保留原世界目录。', { jobId });
            job = await convergeRestoreSwap(this.repo, job, paths, intent, this.io, this.now, error);
          }
          if (job.state === 'done') {
            return completed(job, { oldWorldDir: intent.previous === null ? null : paths.old, preRestoreSnapshotId: job.preRestoreSnapshotId });
          }
        } catch {
          try { error = markRestoreUncertain(this.repo, job); }
          catch { error = STORAGE_ERRORS.RESTORE_RECOVERY_REQUIRED({ jobId }); }
        }
      } else if (workspaceIdentity) {
        try {
          if (JSON.stringify(directoryIdentity(workspace)) === JSON.stringify(workspaceIdentity)) {
            fs.rmSync(workspace, { recursive: true });
          }
        } catch { /* An unverified or inaccessible workspace is retained. */ }
      }

      const cancelled = error?.code === 'STORAGE_CANCELLED' || error?.code === 'CANCELLED' || (!swapMayBeJournaled && signal?.aborted);
      if (cancelled) error = STORAGE_ERRORS.CANCELLED();
      if (error?.code !== 'STORAGE_RESTORE_RECOVERY_REQUIRED') {
        const safeError = error?.status ? error : STORAGE_ERRORS.RESTORE_FAILED('恢复发布前失败，未替换当前世界。', { jobId });
        const state = cancelled ? 'cancelled' : 'failed';
        if (job.state !== state || job.errorCode !== safeError.code) {
          job = this.repo.finishRestore(job, { state, finishedAtMs: this.now(), errorCode: safeError.code, errorMessage: safeError.message });
        }
        error = safeError;
      }
      completed(job, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }
}
