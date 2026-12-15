// storage 模块 HTTP 路由（runtime `server/modules.js` 挂载 /api/v1/storage/...）。
// 规范路径 /api/v1/instances/{id}/backups 由 runtime 重写后也进入本 handler。
// - 实例 ACL：session.instanceIds；scope：GET=read，写=operate。
// - 生产仓储必须可用（迁移 0005）；缺表时明确 503，不以内存索引静默降级。
// - 长任务（创建快照/恢复）走 runtime OperationService：202 + progress 事件 + 取消；
//   用 ?sync=1 可同步返回（仅测试/运维，dev DB）。
// - 所有重 I/O/hash 均为异步实现，不阻塞 loopback 事件循环。
import { ApiError, ERRORS } from '../core/errors.js';
import { getStorageService, publicHotBackupsEnabled, storageCapabilities, resetStorageServiceForTests } from './bootstrap.js';
import { STORAGE_ERRORS } from './errors.js';
import { applyScheduled, previewScheduled, readScheduledCleanup } from './scheduled-cleanup.js';

async function loadArchive() {
  try { return await import('./archive.js'); }
  catch { throw STORAGE_ERRORS.MODULE_UNAVAILABLE(); }
}

function resetForTests() {
  resetStorageServiceForTests();
}

function requireScope(session, scope) {
  if (!Array.isArray(session?.scopes) || !session.scopes.includes(scope)) throw ERRORS.FORBIDDEN(`需要 ${scope} 权限`);
}

function requireInstanceAccess(session, instanceId) {
  if (!session?.instanceIds) return;
  if (!session.instanceIds.includes(instanceId)) throw ERRORS.INSTANCE_FORBIDDEN(instanceId);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-request-id': res.locals?.requestId ?? '',
  });
  res.end(payload);
  return true;
}

async function readJson(req, maxBytes = 1024 * 1024) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) throw ERRORS.BAD_REQUEST('Content-Type 必须为 application/json');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw ERRORS.PAYLOAD_TOO_LARGE();
    chunks.push(chunk);
  }
  if (total === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw ERRORS.BAD_REQUEST('请求体不是合法 JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw ERRORS.BAD_REQUEST('请求体必须是 JSON 对象');
  return parsed;
}

/** 长任务：有 OperationService 则 202；否则同步返回（只用于无 operations 的测试 harness）。 */
function startOperation({ ctx, services, kind, instanceId, runner, sync }) {
  if (sync || !services?.operations) {
    return { sync: true };
  }
  const operations = services.operations;
  const op = operations.create({ kind, instanceId, cancellable: true });
  operations.start(op, async ({ signal, progress }) => {
    return runner({ signal, progress: (p) => progress(p) });
  });
  return { sync: false, op };
}

/** 内存锁（可选；与 runtime scheduler 的维护锁兼容）。顺序要求：先内存、后 DB。 */
async function withMaintenanceLock(services, instanceId, fn, options = {}) {
  const maintenance = services?.instanceMaintenance;
  if (maintenance && typeof maintenance.withLock === 'function') return maintenance.withLock(instanceId, fn, options);
  return fn();
}

/**
 * 获取 storage-write 持久锁（task36）。顺序：InstanceMaintenance(内存) → instance_operation_lock(DB)。
 * 缺失 instanceLocks 时 fail-closed LOCK_UNAVAILABLE（不在无锁状态写实例）。
 * 只用于持有到操作完成；释放由调用方在 finally/Operation runner 完成。
 */
async function acquireStorageWriteLock(services, instanceId, { waitMs = 2000, signal = null, operationId = null } = {}) {
  const locks = services?.instanceLocks;
  if (!locks || typeof locks.acquire !== 'function') throw ERRORS.LOCK_UNAVAILABLE();
  return withMaintenanceLock(services, instanceId, () => locks.acquire(instanceId, { purpose: 'storage-write', waitMs, signal, operationId }), { signal });
}

function assertStorageStopped(service, instanceId) {
  if (service.snapshots.runtime.isRunning?.(instanceId)) {
    throw STORAGE_ERRORS.INSTANCE_RUNNING({ instanceId, hint: '请先显式停止实例（stop），再执行备份/恢复' });
  }
}

/** 有 Operation 时先建 op，再抢 storage-write 锁；抢锁失败取消 op，确保错误同步返回。 */
async function beginLockedOperation({ services, instanceId, kind, operationId, waitMs = 2000 }) {
  const operations = services?.operations ?? null;
  const op = operations ? operations.create({ kind, instanceId, cancellable: true }) : null;
  try {
    const handle = await acquireStorageWriteLock(services, instanceId, {
      waitMs,
      operationId: operationId ?? op?.id ?? null,
      signal: op?.controller?.signal ?? null,
    });
    return { op, handle };
  } catch (error) {
    if (op) {
      try {
        operations.cancel(op.id);
      } catch {
        /* 忽略 */
      }
    }
    throw error;
  }
}

/**
 * @param {{req: any, res: any, url: URL, session: any, parts: string[], services: any,
 *   config: any, bus: any, requestId?: string, readJson?: Function, sendJson?: Function}} ctx
 * @returns {Promise<boolean>} true = 已写响应
 */
export async function handle(ctx) {
  const { req, res, url, session, parts, services, config, bus } = ctx;
  const send = ctx.sendJson ?? ((r, status, body) => sendJson(r, status, body));
  const readBody = async () => (ctx.readJson ? ctx.readJson(req) : readJson(req, config?.limits?.maxBodyBytes));
  if (parts[2] !== 'storage') return false;
  const rest = parts.slice(3);
  const sync = url.searchParams.get('sync') === '1';

  if (rest.length === 0) {
    if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
    requireScope(session, 'read');
    let caps;
    try {
      caps = storageCapabilities({ services, config, service: getStorageService({ services, config, bus }) });
    } catch (error) {
      caps = { module: 'storage', version: 1, repo: 'unavailable', error: { code: error?.code, message: String(error?.message ?? error) } };
    }
    return send(res, 200, { storage: caps });
  }
  if (rest[0] === 'capabilities' && req.method === 'GET') {
    requireScope(session, 'read');
    return send(res, 200, { storage: storageCapabilities({ services, config, service: getStorageService({ services, config, bus }) }) });
  }
  if (rest[0] !== 'instances' || !rest[1]) return false;
  const instanceId = rest[1];
  requireScope(session, req.method === 'GET' ? 'read' : 'operate');
  requireInstanceAccess(session, instanceId);
  const service = getStorageService({ services, config, bus });

  const resource = rest[2] ?? null;
  const resourceId = rest[3] ?? null;
  const action = rest[4] ?? null;

  if (resource === 'capabilities' && resourceId === null && req.method === 'GET') {
    service.snapshots.instance(instanceId);
    const hotBackup = publicHotBackupsEnabled(services, config) && services.processManager.canHotBackup(instanceId);
    return send(res, 200, { hotBackup });
  }
  if (config?.backupsEnabled === false) throw ERRORS.NOT_IMPLEMENTED('当前环境未启用备份');

  if (resource === 'worlds' && req.method === 'GET') {
    return send(res, 200, service.listWorlds(instanceId));
  }
  if (resource === 'reindex' && req.method === 'POST') {
    const result = await service.reindex(instanceId);
    return send(res, 200, { reindex: result });
  }
  if ((resource === 'snapshots' || resource === 'backups') && resourceId === null) {
    if (req.method === 'GET') {
      return send(res, 200, await service.listSnapshotsWithWorld(instanceId, {
        worldId: url.searchParams.get('worldId') ?? undefined,
        category: url.searchParams.get('category'),
        cursor: url.searchParams.get('cursor') ?? null,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      }));
    }
    if (req.method === 'POST') {
      const body = await readBody();
      if (body.kind && body.kind !== 'manual') throw ERRORS.NOT_IMPLEMENTED('此接口只创建手动备份');
      const hot = body.mode === 'hot';
      if (hot && !publicHotBackupsEnabled(services, config)) throw ERRORS.NOT_IMPLEMENTED('当前环境未启用热备');
      if (body.stopIfRunning === true) throw ERRORS.BAD_REQUEST('本切片不自动停止实例，请先显式调用 stop');
      const options = {
        worldId: body.worldId ?? undefined,
        worldRelPath: body.worldRelPath ?? undefined,
        kind: 'manual',
        mode: hot ? 'hot' : 'stopped',
        requireHot: hot,
        clone: body.clone !== false,
        reusePreviousManifest: body.reusePreviousManifest === true,
      };
      const assertSnapshotAllowed = () => {
        if (hot) service.snapshots.preflight(instanceId, options);
        else assertStorageStopped(service, instanceId);
      };
      assertSnapshotAllowed();
      if (sync || !services?.operations) {
        const handle = await acquireStorageWriteLock(services, instanceId, { waitMs: 2000 });
        try {
          assertSnapshotAllowed();
          const snapshot = await service.createSnapshot(instanceId, options);
          return send(res, 201, { snapshot });
        } finally {
          await handle.release().catch(() => {});
        }
      }
      const { op, handle } = await beginLockedOperation({ services, instanceId, kind: 'storage.snapshot.create' });
      try {
        assertSnapshotAllowed();
        services.operations.start(op, async ({ signal, progress, beginCommit }) => {
          try {
            assertSnapshotAllowed();
            return await service.createSnapshot(instanceId, {
              ...options,
              operationId: op.id,
              signal,
              onProgress: progress,
              beginCommit,
            });
          } finally {
            await handle.release().catch(() => {});
          }
        });
      } catch (error) {
        await handle.release().catch(() => {});
        try {
          services.operations.cancel(op.id);
        } catch {
          /* 忽略 */
        }
        throw error;
      }
      return send(res, 202, { operation: services.operations.view(op) });
    }
    throw ERRORS.METHOD_NOT_ALLOWED();
  }
  if ((resource === 'snapshots' || resource === 'backups') && resourceId) {
    if (resource === 'backups' && resourceId === 'import' && action === null && req.method === 'POST') {
      if (typeof services.instanceLocks?.withLock !== 'function') throw ERRORS.LOCK_UNAVAILABLE();
      const { importBackupArchive } = await loadArchive();
      return withMaintenanceLock(services, instanceId, () => services.instanceLocks.withLock(instanceId,
        { purpose: 'storage-write', waitMs: 2_000 }, async () => {
          const snapshot = await importBackupArchive(service.snapshots, instanceId, url.searchParams.get('worldId'), req);
          return send(res, 201, { snapshot });
        }));
    }
    if (resource === 'backups' && action === 'download' && req.method === 'GET' && rest.length === 5) {
      const { downloadBackupArchive, readBackupResume } = await loadArchive();
      const controller = new AbortController();
      const { signal } = controller;
      const disconnect = () => { if (!res.writableFinished) controller.abort(); };
      const authorize = () => {
        signal.throwIfAborted();
        ctx.authorizeBackupDownload(instanceId);
      };
      if (res.destroyed || req.aborted) return true;
      res.once('close', disconnect);
      res.once('error', disconnect);
      let handle;
      try {
        authorize();
        const resume = readBackupResume(req);
        handle = await acquireStorageWriteLock(services, instanceId, { signal });
        authorize();
        await downloadBackupArchive(service.snapshots, instanceId, resourceId, res, { resume, signal, authorize });
      } catch (error) {
        if (signal.aborted) return true;
        // A failed replay can still return JSON. Neither fs errors nor snapshot
        // diagnostics (which may contain local paths) belong in that response.
        if (error instanceof ApiError) {
          if (!handle) throw error;
          throw new ApiError(error.code, error.message, { status: error.status });
        }
        throw ERRORS.INTERNAL('无法导出备份，请检查备份是否完整后重试');
      } finally {
        res.off('close', disconnect);
        res.off('error', disconnect);
        await handle?.release().catch(() => {});
      }
      return true;
    }
    if (action === null && req.method === 'GET') {
      return send(res, 200, { snapshot: await service.getSnapshotWithWorld(instanceId, resourceId) });
    }
    if (action === null && req.method === 'DELETE') {
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const handle = await acquireStorageWriteLock(services, instanceId, { waitMs: 2000 });
      try {
        return send(res, 200, await service.removeSnapshot(instanceId, resourceId, { force }));
      } finally {
        await handle.release().catch(() => {});
      }
    }
    if (action === 'verify' && req.method === 'POST') {
      const body = await readBody();
      const sample = body.sample === undefined ? null : body.sample;
      if (sample !== null && (!Number.isInteger(sample) || sample < 1 || sample > 10000)) {
        throw ERRORS.BAD_REQUEST('sample 必须为 1..10000 的整数或 null');
      }
      return send(res, 200, await service.verifySnapshot(instanceId, resourceId, { sample }));
    }
    if (action === 'manifest' && req.method === 'GET') {
      return send(res, 200, await service.readManifestPage(instanceId, resourceId, {
        offset: url.searchParams.get('offset') ?? 0,
        limit: url.searchParams.get('limit') ?? 100,
      }));
    }
    if (action === 'restore' && req.method === 'GET' && rest.length === 5) {
      const review = await service.reviewRestore(instanceId, resourceId, { canOperate: session.scopes.includes('operate') });
      return send(res, 200, { review });
    }
    if (action === 'restore' && req.method === 'POST') {
      const body = await readBody();
      return handleRestore({ ctx, res, services, service, instanceId, snapshotId: resourceId, body, sync, send });
    }
    throw ERRORS.NOT_FOUND('未知存储资源');
  }
  if (resource === 'restores') {
    if (resourceId === null && req.method === 'POST') {
      const body = await readBody();
      if (typeof body.snapshotId !== 'string') throw ERRORS.BAD_REQUEST('缺少 snapshotId');
      return handleRestore({ ctx, res, services, service, instanceId, snapshotId: body.snapshotId, body, sync, send });
    }
    if (resourceId === null && req.method === 'GET') {
      return send(res, 200, service.listRestoreJobs(instanceId, { limit: url.searchParams.get('limit') ?? 20, cursor: url.searchParams.get('cursor') }));
    }
    if (resourceId && req.method === 'GET') {
      return send(res, 200, { restore: service.getRestoreJob(instanceId, resourceId) });
    }
    throw ERRORS.METHOD_NOT_ALLOWED();
  }
  if (resource === 'retention' && (resourceId === 'scheduled-preview' || resourceId === 'scheduled-apply')) {
    requireScope(session, 'read');
    if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
    if (req.url !== '/api/v1/instances/' + instanceId + '/retention/' + resourceId ||
        req.headers['content-encoding'] !== undefined || req.headersDistinct?.authorization?.length !== 1 ||
        req.headersDistinct?.['content-type']?.length !== 1) throw ERRORS.BAD_REQUEST();
    const authorize = ctx.authorizeScheduledCleanup;
    if (!authorize || !session.sessionId) throw ERRORS.FORBIDDEN();
    const apply = resourceId === 'scheduled-apply';
    const input = await readScheduledCleanup(req, config?.limits?.maxBodyBytes, apply);
    authorize();
    if (!apply) {
      const review = previewScheduled(service, instanceId, session.sessionId, input);
      authorize();
      return send(res, 200, { review });
    }
    if (typeof services.instanceLocks?.withLock !== 'function') throw ERRORS.LOCK_UNAVAILABLE();
    try {
      const cleanup = await withMaintenanceLock(services, instanceId, () =>
        services.instanceLocks.withLock(instanceId, { purpose: 'storage-write', waitMs: 2000 }, () => {
          authorize();
          return applyScheduled(service, instanceId, session.sessionId, input, authorize);
        }));
      authorize();
      return send(res, 200, { cleanup });
    } catch (error) {
      // Do not return the filesystem lock path or the other writer's identity.
      if (['STORAGE_LOCK_HELD', 'INSTANCE_BUSY', 'LOCK_TIMEOUT'].includes(error?.code)) throw STORAGE_ERRORS.LOCK_HELD();
      throw error;
    }
  }
  if (resource === 'retention' && (resourceId === null || resourceId === 'preview' || resourceId === 'apply')) {
    if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
    const body = await readBody();
    const apply = resourceId === 'apply' || (resourceId === null && body.apply === true);
    if (!apply) {
      const result = await service.applyRetention(instanceId, body.policy ?? body, { preview: true });
      return send(res, 200, { retention: result });
    }
    const handle = await acquireStorageWriteLock(services, instanceId, { waitMs: 2000 });
    try {
      const result = await service.applyRetention(instanceId, body.policy ?? body, { preview: false });
      return send(res, 200, { retention: result });
    } finally {
      await handle.release().catch(() => {});
    }
  }
  return false;
}

async function handleRestore({ ctx, res, services, service, instanceId, snapshotId, body, sync, send }) {
  // Exact mode only: do not coerce unknown/misspelled values into production.
  const mode = body.mode === undefined ? 'production' : body.mode;
  if (mode !== 'production' && mode !== 'sandbox') {
    throw ERRORS.BAD_REQUEST('mode 必须为 production 或 sandbox');
  }
  if (body.expectedRevision !== undefined &&
      (mode !== 'production' || typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedRevision))) {
    throw ERRORS.BAD_REQUEST('恢复预检标识无效');
  }
  const options = {
    snapshotId,
    expectedRevision: body.expectedRevision,
    mode,
    confirmVersionChange: body.confirmVersionChange === true,
    preRestoreSnapshot: mode === 'production',
    verifySample: body.verifySample ?? null,
  };
  if (options.mode === 'sandbox') {
    // sandbox 只复制到隔离目录，不改实例世界；不占 storage-write 锁
    const result = await service.restore(instanceId, options);
    return send(res, 200, { restore: result });
  }
  // production：必须已 stopped；不自动 stop（用户显式 stop 后才可恢复）
  assertStorageStopped(service, instanceId);
  // Preflight before creating an async operation: version/core/loader mismatch
  // must be a synchronous hard reject, not a 202 that later fails.
  await service.preflightRestore(instanceId, options);
  if (sync || !services?.operations) {
    const handle = await acquireStorageWriteLock(services, instanceId, { waitMs: 2000 });
    try {
      assertStorageStopped(service, instanceId);
      const result = await service.restore(instanceId, options);
      return send(res, 200, { restore: result });
    } finally {
      await handle.release().catch(() => {});
    }
  }
  const { op, handle } = await beginLockedOperation({ services, instanceId, kind: 'storage.restore' });
  try {
    assertStorageStopped(service, instanceId);
    services.operations.start(op, async ({ signal, progress, beginCommit }) => {
      try {
        assertStorageStopped(service, instanceId);
        return await service.restore(instanceId, { ...options, operationId: op.id, signal, onProgress: progress, beginCommit });
      } finally {
        await handle.release().catch(() => {});
      }
    });
  } catch (error) {
    await handle.release().catch(() => {});
    try {
      services.operations.cancel(op.id);
    } catch {
      /* 忽略 */
    }
    throw error;
  }
  return send(res, 202, { operation: services.operations.view(op) });
}

export { resetForTests, storageCapabilities };
