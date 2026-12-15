// storage 模块入口：组合快照/恢复/世界发现/保留/调度。
// 依赖注入：repo（生产由 backend/db 提供）、runtime（进程/适配器接口）、events（EventBus）。
// storage 不建 HTTP server、不建库、不跑迁移、不杀进程。
import { SnapshotService } from './snapshot.js';
import { RestoreService } from './restore.js';
import { StorageScheduler } from './scheduler.js';
import { evaluateRetention, normalizeRetention } from './retention.js';
import { uuidv7 } from '../core/ids.js';
import { primaryWorldRelPath, readServerProperties } from './worlds.js';
import { STORAGE_ERRORS } from './errors.js';

export class StorageService {
  constructor(deps) {
    this.repo = deps.repo;
    this.runtime = deps.runtime;
    this.events = deps.events ?? null;
    this.snapshots = new SnapshotService({ ...deps, repo: deps.repo, runtime: deps.runtime, events: deps.events });
    this.restores = new RestoreService({ ...deps, repo: deps.repo, runtime: deps.runtime, snapshots: this.snapshots, events: deps.events });
    this.scheduler = new StorageScheduler({ maxConcurrent: deps.maxConcurrentJobs ?? 2, events: deps.events, uuid: deps.uuid ?? uuidv7 });
    this.uuid = deps.uuid ?? uuidv7;
    /** instanceId -> Map(operationId -> {kind, startedAtMs})，供 runtime 调度器在 save-all 前查询。 */
    this.active = new Map();
  }

  _begin(instanceId, kind, operationId) {
    let map = this.active.get(instanceId);
    // Sandbox restores and reindexing also change the set or its protection
    // without acquiring the runtime's storage-write lock.
    if (map?.size && (kind === 'scheduled-cleanup' || [...map.values()].some(job => job.kind === 'scheduled-cleanup'))) {
      throw STORAGE_ERRORS.LOCK_HELD();
    }
    if (!map) {
      map = new Map();
      this.active.set(instanceId, map);
    }
    map.set(operationId, { kind, startedAtMs: Date.now() });
    return { instanceId, operationId, kind };
  }

  _end(token) {
    const map = this.active.get(token.instanceId);
    if (!map) return;
    map.delete(token.operationId);
    if (map.size === 0) this.active.delete(token.instanceId);
  }

  /** 是否有 storage 侧作业（snapshot/restore/retention）在跑；runtime 调度器用于避免 save-all 与 quiesce/copy 重叠。 */
  isBusy(instanceId) {
    const map = this.active.get(instanceId);
    // Reindexing participates in cleanup exclusion only. It never paused the
    // existing save/backup scheduler, whose busy signal stays unchanged.
    const entries = map ? [...map.entries()].filter(([, job]) => job.kind !== 'reindex') : [];
    return {
      busy: entries.length > 0,
      kinds: [...new Set(entries.map(([, v]) => v.kind))],
      operationIds: entries.map(([id]) => id),
    };
  }

  /** 发现并注册世界（含改名疑似 warnings）。 */
  discoverWorlds(instanceId) {
    return this.snapshots.discover(instanceId);
  }

  listWorlds(instanceId) {
    const result = this.snapshots.discover(instanceId);
    const present = new Map(result.worlds.map(world => [world.id, world]));
    let worlds = this.snapshots.registeredWorlds(instanceId).map(world => present.get(world.id) ?? world);
    if (worlds.some((w) => !w.kind)) {
      const { instance } = this.snapshots.layoutFor(instanceId);
      const primary = primaryWorldRelPath(instance.rootDir, readServerProperties(instance.rootDir));
      worlds = worlds.map((w) => ({ ...w, kind: w.relPath === primary ? 'primary' : (w.kind ?? 'discovered') }));
    }
    return {
      items: worlds.map((w) => ({
        id: w.id,
        relPath: w.relPath,
        kind: w.kind,
        levelName: w.levelName ?? null,
        dataVersion: w.dataVersion ?? null,
        versionName: w.versionName ?? null,
        levelFingerprint: w.levelFingerprint ?? null,
        lastSeenAtMs: w.lastSeenAtMs ?? null,
        present: present.has(w.id),
      })),
      warnings: result.warnings,
    };
  }

  createSnapshot(instanceId, options = {}) {
    const operationId = options.operationId ?? this.uuid();
    const token = this._begin(instanceId, 'snapshot', operationId);
    return this.snapshots.create(instanceId, { ...options, operationId }).finally(() => this._end(token));
  }

  /**
   * runtime 调度引擎（方案 A）到期调用的入口：kind 固定 scheduled；不自己起 cron。
   * 运行中且无 hot adapter / 无法确认 → 同步抛 STORAGE_QUIESCE_UNSUPPORTED(409)；
   * runtime 必须按实例串行调用（await 完成后再排下一个 save/snapshot/restore）。
   */
  createScheduledSnapshot(instanceId, options = {}) {
    if (options.kind && options.kind !== 'scheduled') {
      throw STORAGE_ERRORS.CONFIG_INVALID(`createScheduledSnapshot 只接受 kind=scheduled，收到 ${options.kind}`);
    }
    return this.createSnapshot(instanceId, {
      kind: 'scheduled',
      worldId: options.worldId,
      worldRelPath: options.worldRelPath,
      mode: options.mode ?? 'auto',
      stopIfRunning: options.stopIfRunning === true,
      clone: options.clone !== false,
      operationId: options.operationId,
      signal: options.signal ?? null,
    });
  }

  /** 通过有界调度器创建（runtime 后续按需调用；HTTP 当前直接同步调用 createSnapshot）。 */
  createSnapshotQueued(instanceId, options) {
    return this.scheduler.submit({
      instanceId,
      kind: options?.kind ?? 'manual',
      priority: options?.priority ?? 0,
      run: () => this.snapshots.create(instanceId, options),
    });
  }

  listSnapshots(instanceId, query = {}) {
    return this.snapshots.list(instanceId, query);
  }

  getSnapshot(instanceId, snapshotId) {
    return this.snapshots.get(instanceId, snapshotId).view;
  }

  /** API 历史 detail：附加快照自身 meta 中的世界事实（legacy → world:null）。 */
  getSnapshotWithWorld(instanceId, snapshotId) {
    return this.snapshots.getWithWorld(instanceId, snapshotId);
  }

  /** API 历史 list：附加每条的不可变 world 元数据，不 join 当前世界。 */
  listSnapshotsWithWorld(instanceId, query = {}) {
    return this.snapshots.listWithWorld(instanceId, query);
  }

  verifySnapshot(instanceId, snapshotId, options) {
    return this.snapshots.verify(instanceId, snapshotId, options);
  }

  readManifestPage(instanceId, snapshotId, options) {
    return this.snapshots.readManifestPage(instanceId, snapshotId, options);
  }

  removeSnapshot(instanceId, snapshotId, options) {
    return this.snapshots.remove(instanceId, snapshotId, options);
  }

  reviewRestore(instanceId, snapshotId, options) {
    return this.restores.review(instanceId, snapshotId, options);
  }

  preflightRestore(instanceId, options = {}) {
    return this.restores.preflight(instanceId, options);
  }

  restore(instanceId, options = {}) {
    const operationId = options.operationId ?? this.uuid();
    const token = this._begin(instanceId, 'restore', operationId);
    return this.restores.restore(instanceId, { ...options, operationId }).finally(() => this._end(token));
  }

  listRestoreJobs(instanceId, query = {}) {
    const page = this.repo.listRestoreJobs(instanceId, query);
    return { items: page.items, nextCursor: page.nextCursor };
  }

  getRestoreJob(instanceId, jobId) {
    return this.repo.getRestoreJob(instanceId, jobId);
  }

  /** 保留策略预览（不删除）。 */
  previewRetention(instanceId, policy = {}, { now = Date.now(), kind = null, worldId = null, onPage } = {}) {
    this.snapshots.instance(instanceId);
    const all = [];
    const normalized = normalizeRetention(policy);
    const protectIds = new Set(normalized.protectIds);
    let cursor = null;
    for (;;) {
      const page = this.repo.listSnapshots(instanceId, { cursor, limit: 200, kind, worldId, readyOnly: true });
      all.push(...page.items);
      const protections = this.snapshots.deletionProtections(instanceId, page.items);
      onPage?.(page.items, protections);
      for (const id of protections.keys()) protectIds.add(id);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return evaluateRetention(all, { ...normalized, protectIds: [...protectIds] }, { now });
  }

  /**
   * 应用/预览保留策略；受保护快照跳过并返回原因。
   * runtime 只透传 retention，不解释、不删除快照。
   * @param {string} instanceId
   * @param {object} policy retention（keepLast/maxAgeMs/maxTotalBytes/keepPreRestore/protectIds）
   * @param {{preview?: boolean, dryRun?: boolean, now?: number}} [options]
   * @returns {Promise<{deleted: Array, kept: Array, skipped: Array, preview: boolean}>}
   */
  async applyRetention(instanceId, policy = {}, { preview = false, dryRun = false, now = Date.now(), kind = null, worldId = null } = {}) {
    const summarize = entry => ({ snapshotId: entry.snapshot.id, reason: entry.reason });
    if (preview || dryRun) {
      const plan = this.previewRetention(instanceId, policy, { now, kind, worldId });
      return { preview: true, deleted: plan.delete.map(entry => ({ ...summarize(entry), preview: true })), kept: plan.keep.map(summarize), skipped: [] };
    }
    const token = this._begin(instanceId, 'retention', this.uuid());
    try {
      const plan = this.previewRetention(instanceId, policy, { now, kind, worldId });
      const deleted = [];
      const skipped = [];
      for (const entry of plan.delete) {
        try {
          await this.snapshots.remove(instanceId, entry.snapshot.id);
          deleted.push(summarize(entry));
        } catch (error) {
          skipped.push({ snapshotId: entry.snapshot.id, reason: entry.reason, code: error?.code ?? null, message: String(error?.message ?? error) });
        }
      }
      return { preview: false, deleted, kept: plan.keep.map(summarize), skipped };
    } finally {
      this._end(token);
    }
  }

  async cleanScheduled(instanceId, select, authorize) {
    const token = this._begin(instanceId, 'scheduled-cleanup', this.uuid());
    try {
      return await this.snapshots.removeScheduled(instanceId, select, authorize);
    } finally {
      this._end(token);
    }
  }

  async reindex(instanceId) {
    const token = this._begin(instanceId, 'reindex', this.uuid());
    try {
      return await this.snapshots.reindex(instanceId);
    } finally {
      this._end(token);
    }
  }

  capabilities() {
    return (
      this.capabilitiesProvider?.() ?? {
        snapshots: true,
        restore: true,
        hotBackup: 'unsupported',
        apfsClone: 'optional-same-volume',
        index: 'memory-rebuild-from-meta',
      }
    );
  }
}

/** 便捷工厂。 */
export function createStorageService(deps) {
  return new StorageService(deps);
}

export { SnapshotService } from './snapshot.js';
export { RestoreService } from './restore.js';
export { StorageScheduler } from './scheduler.js';
export { InMemoryStorageRepository, StorageRepository } from './repo.js';
export { evaluateRetention, normalizeRetention, DEFAULT_RETENTION } from './retention.js';
export { STORAGE_ERRORS } from './errors.js';
