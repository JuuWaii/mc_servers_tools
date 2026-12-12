// storage 服务单例装配：routes（HTTP）与 runtime 调度器（in-process）共用同一实例，
// 这样 isBusy/active operation 对两边可见。storage 不建 HTTP server、不建库/迁移。
import { ERRORS } from '../core/errors.js';
import { SqliteStorageRepository } from './repo.js';
import { createStorageService } from './index.js';
import { STORAGE_ERRORS } from './errors.js';
import { hasUnresolvedGenerationLaunch } from '../runtime/generation-launch.js';

let cache = { services: null, service: null };

/** 仅测试用：清空单例缓存。 */
export function resetStorageServiceForTests() {
  cache = { services: null, service: null };
}

/** 把 backend 服务适配成 storage 需要的 runtime 端口。 */
export function buildRuntimePort(services) {
  const instances = services.instances;
  return {
    get(instanceId) {
      const row = instances.get(instanceId);
      if (!row) throw ERRORS.INSTANCE_NOT_FOUND();
      let view = null;
      try {
        view = services.instanceService?.getOrThrow?.(instanceId) ?? null;
      } catch {
        view = null;
      }
      return { ...row, ...(view ?? {}), rootDir: row.rootDir };
    },
    isRunning(instanceId) {
      const pm = services.processManager;
      if (pm?.status) {
        try {
          return Boolean(pm.status(instanceId).running);
        } catch {
          /* 回退 DB 状态 */
        }
      }
      const row = instances.get(instanceId);
      return Boolean(row && row.state === 'running');
    },
    ...(instances.db ? { isRestoreStopped(instanceId) {
      const row = instances.get(instanceId);
      const db = instances.db;
      return Boolean(row && row.deletedAtMs == null && ['stopped', 'crashed'].includes(row.state) &&
        !db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(instanceId) &&
        !hasUnresolvedGenerationLaunch(db, instanceId));
    } } : {}),
    adapterFor(instanceId) {
      const pm = services.processManager;
      if (typeof pm?.adapterFor === 'function') return pm.adapterFor(instanceId);
      return {
        capability: () => 'unsupported',
        quiesce: async () => {
          throw STORAGE_ERRORS.QUIESCE_UNSUPPORTED({ instanceId, reason: 'core-save-adapter-not-implemented' });
        },
        release: async () => {},
      };
    },
    stop(instanceId, opts = {}) {
      const pm = services.processManager;
      if (typeof pm?.stop === 'function') return pm.stop(instanceId, opts, { actor: 'storage', requestId: null });
      return Promise.resolve({ stopped: false, pid: null, instanceId, reason: 'process-management-unavailable' });
    },
  };
}

/** 生产：必须用 backend/db 的迁移表；缺表明确报错，不自动降级内存索引。 */
function resolveRepository(services) {
  if (services.storageRepository) return { repo: services.storageRepository, kind: 'injected' };
  const db = services.instances?.db;
  if (!db) throw STORAGE_ERRORS.DB_NOT_MIGRATED({ reason: 'no-db' });
  try {
    return { repo: new SqliteStorageRepository(db), kind: 'sqlite' };
  } catch (error) {
    throw STORAGE_ERRORS.DB_NOT_MIGRATED({ reason: 'schema-missing', detail: String(error?.message ?? error) });
  }
}

export function publicHotBackupsEnabled(services, config) {
  return config?.backupsEnabled === true && config.allowHotBackups === true
    && services?.processManager?.hotBackupsEnabled?.() === true;
}

export function storageCapabilities({ services, service, config }) {
  return {
    module: 'storage',
    version: 1,
    list: true,
    snapshots: true,
    backups: true,
    verify: true,
    manifest: true,
    restore: true,
    retention: true,
    reindex: true,
    scheduling: { snapshot: config?.backupsEnabled === true && Boolean(services?.scheduler), engine: 'runtime' },
    operations: Boolean(services?.operations),
    operationLock: Boolean(services?.instanceLocks?.acquire),
    historyWorldMetadata: 'snapshot-meta-v1',
    hotBackup: publicHotBackupsEnabled(services, config) ? 'vanilla-1.20.4-opt-in' : 'unsupported',
    apfsClone: 'optional-same-volume',
    repo: service?.repoKind ?? 'unavailable',
  };
}

/**
 * 获取（或创建）storage 单例。runtime main 可调用一次得到同一实例：
 *   const storage = getStorageService({ services, config, bus });
 * 之后 services.storage 供其它模块读取（不写 profile/全局状态）。
 */
export function getStorageService({ services, config = null, bus = null } = {}) {
  if (!services) throw STORAGE_ERRORS.CONFIG_INVALID('getStorageService 需要 services');
  if (services.storage) return services.storage;
  if (cache.service && cache.services === services) return cache.service;
  const { repo, kind } = resolveRepository(services);
  const service = createStorageService({
    repo,
    runtime: buildRuntimePort(services),
    events: bus ?? null,
    hashConcurrency: config?.storage?.hashConcurrency ?? 1, // 默认 1：低影响，不抢 tick/事件循环
    allowClone: config?.storage?.allowClone ?? true,
    cpPath: config?.storage?.cpPath ?? '/bin/cp',
    quotaMarginBytes: config?.storage?.quotaMarginBytes,
    backupsRoot: config?.storage?.backupsRoot ?? null,
    maxConcurrentJobs: config?.storage?.maxConcurrentJobs ?? 2,
  });
  service.repoKind = kind;
  service.capabilitiesProvider = () => storageCapabilities({ services, service, config });
  services.storage = service; // 只挂到传入的 services 容器，供 runtime 调度器 in-process 使用
  cache = { services, service };
  return service;
}
