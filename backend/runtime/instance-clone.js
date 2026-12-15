import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isUuid, uuidv7 } from '../core/ids.js';
import { ApiError, ERRORS } from '../core/errors.js';
import { durableWrite } from './operations.js';
import { buildStartupEligibility } from './startup-eligibility.js';
import { assertRestoreStartable } from '../storage/restore-recovery.js';
import { installedLoaderSpec } from './managed-loader-spec.js';
import { assertManagedLoaderJava } from './managed-loader-launch.js';
import { assertNativeJavaBinding, nativeJavaArch } from './java.js';

const pending = (db, opId) => db.prepare('SELECT * FROM instance_clone WHERE operation_id=? AND pending=1').get(opId);
const conflict = message => new ApiError('CLONE_SOURCE_INVALID', message, { status: 409 });

function locations(dataDir, id) {
  if (!isUuid(id)) throw conflict('目标标识无效');
  const parent = path.join(dataDir, 'instances');
  if (fs.realpathSync(parent) !== path.join(fs.realpathSync(dataDir), 'instances')) throw conflict('实例目录不安全');
  return { parent, stage: path.join(parent, '.clone-' + id), root: path.join(parent, id) };
}

function owned(file, row) {
  const s = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return s?.isDirectory() && String(s.dev) === row.stage_dev && String(s.ino) === row.stage_ino;
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// A crash anywhere between mkdir and COMMIT leaves exactly one pending record.
// Never remove a registered root or another directory that replaced our stage.
async function discard(db, dataDir, row) {
  if (db.prepare('SELECT 1 FROM instance WHERE id=?').get(row.target_id)) throw conflict('请检查克隆登记状态');
  const { stage, root, parent } = locations(dataDir, row.target_id);
  if (row.stage_dev === null) {
    // No file can have been written before the directory identity was saved.
    try { fs.rmdirSync(stage); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  } else {
    for (const file of [stage, root]) {
      if (owned(file, row)) await rm(file, { recursive: true, force: true });
    }
  }
  syncDirectory(parent);
  db.prepare('UPDATE instance_clone SET pending=0 WHERE operation_id=?').run(row.operation_id);
}

export async function recoverClones(db, dataDir) {
  db.prepare(`UPDATE operation SET state='failed',cancellable=0,error_json=?,updated_at_ms=?
    WHERE kind='instance.clone' AND state IN ('queued','running')`).run(JSON.stringify({
    code: 'CLONE_INTERRUPTED', message: '管理器在克隆完成前退出，请重新克隆。',
  }), Date.now());
  db.exec(`DELETE FROM instance_operation_lock WHERE purpose='storage-write' AND
    EXISTS(SELECT 1 FROM instance_clone c WHERE c.operation_id=instance_operation_lock.operation_id
      AND c.source_id=instance_operation_lock.instance_id)`);
  for (const row of db.prepare('SELECT * FROM instance_clone WHERE pending=1').all()) {
    try { await discard(db, dataDir, row); }
    catch { /* Retain the ownership record. Unrelated instances remain usable. */
      db.prepare('UPDATE operation SET error_json=? WHERE id=?').run(JSON.stringify({
        code: 'CLONE_CLEANUP_REQUIRED', message: '克隆暂存目录未清理，请检查磁盘后重启管理器。',
      }), row.operation_id);
    }
  }
}

export function managedLoaderCloneAvailable(services) {
  return process.platform === 'darwin' && Boolean(services.instances?.db) && [
    services.instances.get, services.instanceService?.withReservedPort, services.instanceLocks?.withLock,
    services.operations?.create, services.operations?.start, services.coreReceipts?.getActive,
    services.coreReceipts?.cloneVerifiedCore, services.bindings?.activeForInstance, services.runtimes?.get,
    services.javaService?.setBinding,
  ].every(fn => typeof fn === 'function');
}

function loaderIdentity(services, source, receipt, binding, copyWorld) {
  if (copyWorld) throw conflict('Forge 和 NeoForge 仅支持克隆到新世界，请取消复制已有世界');
  const spec = receipt && installedLoaderSpec(source, receipt);
  if (!spec || source.coreVersion !== spec.build || receipt.instanceCore !== source.core ||
      receipt.receiptVersion !== 1 || receipt.artifactSha1 !== null || receipt.migrationId !== null ||
      !Array.isArray(receipt.launchFlags) || receipt.launchFlags.length) {
    throw conflict('仅支持已受管安装且版本和核心凭证一致的 Forge 或 NeoForge 实例');
  }
  try {
    const runtime = binding && services.runtimes.get(binding.runtimeId);
    if (!runtime || !(runtime.verifiedAtMs > 0) || source.javaBindingId !== binding.id || binding.instanceId !== source.id ||
        binding.checksum !== runtime.sha256 || binding.resolvedArch !== nativeJavaArch()) throw new Error();
    assertManagedLoaderJava(services.instances.db, binding, spec.javaMajor);
    assertNativeJavaBinding(runtime);
    // A runtime checksum may identify the original JDK archive. Pin the
    // installed executable separately across the asynchronous copy.
    const java = fs.lstatSync(binding.resolvedAbsPath, { bigint: true });
    if (!java.isFile() || java.nlink !== 1n) throw new Error();
    return [java.dev, java.ino, java.size, java.ctimeNs, java.mtimeNs].join(':');
  } catch {
    throw conflict('请先为源实例重新绑定已验证的本机 Java ' + spec.javaMajor);
  }
}

function sourceFor(services, id, copyWorld) {
  const { instances, instanceService, bindings, coreReceipts } = services;
  const db = instances.db;
  const source = instances.get(id);
  if (!source || source.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
  assertRestoreStartable(db, id);
  if (source.state !== 'stopped' || db.prepare(`SELECT 1 FROM instance_lock WHERE instance_id=?
    UNION ALL SELECT 1 FROM instance_process WHERE instance_id=?
    UNION ALL SELECT 1 FROM instance_port_change WHERE instance_id=?`).get(id, id, id)) {
    throw conflict('请先正常停服并完成端口变更，再克隆实例');
  }
  const loader = source.core === 'forge' || source.core === 'neoforge';
  if (loader && !managedLoaderCloneAvailable(services)) throw conflict('当前环境无法克隆受管加载器实例');
  if (!loader && !['vanilla', 'paper', 'purpur', 'folia', 'fabric'].includes(source.core)) throw conflict('此核心不支持克隆');
  if (source.id !== id || source.rootDir !== locations(instanceService.dataDir, id).root) throw conflict('实例目录与登记不符');
  const root = fs.lstatSync(source.rootDir, { bigint: true, throwIfNoEntry: false });
  if (!root?.isDirectory()) throw conflict('仅支持管理器内的普通实例目录');
  const binding = bindings.activeForInstance(id);
  let receipt;
  try { receipt = coreReceipts.getActive(id); }
  catch (error) {
    if (loader && error instanceof SyntaxError) throw conflict('受管核心凭证无法解析，请核对源实例');
    throw error;
  }
  return {
    source, binding, receipt,
    loaderRoot: loader ? [root.dev, root.ino, root.ctimeNs].join(':') : null,
    loaderJava: loader ? loaderIdentity(services, source, receipt, binding, copyWorld) : null,
    heap: db.prepare('SELECT * FROM instance_memory_settings WHERE instance_id=?').get(id),
  };
}

async function checkRecovery(services, instanceId) {
  const { instances, bindings, coreReceipts, instanceService } = services;
  const { checks } = await buildStartupEligibility({ db: instances.db, instances, bindings, coreReceipts,
    dataDir: instanceService.dataDir, instanceId });
  if (checks.find(c => c.code === 'STORAGE_RESTORE_CLEAR')?.ok !== true) {
    throw conflict('请先核实世界恢复结果，保留原目录和暂存目录');
  }
  if (checks.some(c => !c.ok && ['MIGRATION_NOT_ACTIVE', 'GENERATION_NOT_PENDING', 'COMPONENT_JOURNAL_CLEAR'].includes(c.code))) {
    throw conflict('源实例存在迁移或组件恢复记录，请先处理恢复');
  }
}

function publish(services, snapshot, job, ownerToken, port, copied) {
  const { instances, instanceService, coreReceipts, javaService, instanceLocks, audit } = services;
  const { source, receipt, binding, heap } = snapshot;
  const { id, opId, name, actor, requestId, copyWorld } = job;
  const db = instances.db;
  const { stage, root, parent } = locations(instanceService.dataDir, id);
  const now = Date.now();
  const result = { instanceId: id };
  durableWrite(db, () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      instanceLocks.assertOwned(source.id, ownerToken, { purpose: 'storage-write' });
      if (JSON.stringify(sourceFor(services, source.id, copyWorld)) !== JSON.stringify(snapshot)
          || !owned(stage, pending(db, opId)) || fs.lstatSync(root, { throwIfNoEntry: false })) {
        throw conflict('源实例或目标目录已变化，请重新克隆');
      }
      if (instances.findByPort(port)) throw ERRORS.INSTANCE_PORT_CONFLICT(port, 'existing-instance');
      instances.insert({ id, name, rootDir: root, port, state: 'stopped', core: source.core,
        mcVersion: source.mcVersion, coreVersion: source.coreVersion, loader: source.loader,
        loaderVersion: source.loaderVersion, createdAtMs: now, updatedAtMs: now });
      if (receipt) coreReceipts.cloneVerifiedCore(source, id, opId, ownerToken, receipt, copied);
      if (heap) db.prepare('INSERT INTO instance_memory_settings VALUES (?,?,?)').run(id, heap.initial_heap_mib, heap.max_heap_mib);
      if (binding) {
        const runtime = services.runtimes.get(binding.runtimeId);
        if (runtime?.realPath !== binding.resolvedAbsPath || runtime?.sha256 !== binding.checksum) throw conflict('请先重新绑定源实例的 Java');
        javaService.setBinding(id, { runtimeId: binding.runtimeId, confirm: true }, { requestId, actor, withinTransaction: true });
      }
      audit.append({ instanceId: id, actor, requestId, action: 'instance.clone', detail: { sourceId: source.id, copyWorld, port } });
      db.prepare(`UPDATE operation SET state='succeeded',result_json=?,cancellable=0,updated_at_ms=? WHERE id=?`)
        .run(JSON.stringify(result), now, opId);
      db.prepare('UPDATE instance_clone SET pending=0 WHERE operation_id=?').run(opId);
      copied?.recheck?.();
      fs.renameSync(stage, root);
      syncDirectory(parent);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  });
  try {
    instanceService.bus.publish('instance.created', { instance: instanceService.getOrThrow(id) }, { instanceId: id });
  } catch { /* A missed notification cannot roll back committed data. */ }
  return result;
}

async function execute(services, job, ctx) {
  const { instances, instanceService, instanceLocks } = services;
  const { opId, sourceId, id, copyWorld } = job;
  const { dataDir } = instanceService;
  const db = instances.db;
  try {
    const { stageClone } = await import('./clone-files.js');
    return await instanceLocks.withLock(sourceId, { purpose: 'storage-write', operationId: opId, signal: ctx.signal },
      async ({ ownerToken }) => {
        const snapshot = sourceFor(services, sourceId, copyWorld);
        if ((snapshot.loaderJava || job.loaderSnapshot) && JSON.stringify(snapshot) !== job.loaderSnapshot)
          throw conflict('源实例在准备克隆时已变化，请重新克隆');
        await checkRecovery(services, sourceId);
        return instanceService.withReservedPort(job, async ({ port }) => {
          const { stage, parent } = locations(dataDir, id);
          fs.mkdirSync(stage, { mode: 0o700 });
          const s = fs.lstatSync(stage, { bigint: true });
          durableWrite(db, () => db.prepare('UPDATE instance_clone SET stage_dev=?,stage_ino=? WHERE operation_id=?')
            .run(String(s.dev), String(s.ino), opId));
          syncDirectory(parent);
          const copied = await stageClone({ ...snapshot, targetId: id, stage, port, copyWorld, signal: ctx.signal, progress: ctx.progress });
          await checkRecovery(services, sourceId);
          ctx.beginCommit();
          return publish(services, snapshot, job, ownerToken, port, copied);
        });
      });
  } catch (error) {
    const row = pending(db, opId);
    if (!row && instances.get(id)) return { instanceId: id };
    if (row) {
      try { await discard(db, dataDir, row); }
      catch { throw new ApiError('CLONE_CLEANUP_REQUIRED', '暂存目录未清理，请检查磁盘后重启管理器'); }
    }
    if (error instanceof ApiError && ['CLONE_SOURCE_INVALID', 'INSTANCE_PORT_BUSY', 'INSTANCE_PORT_CONFLICT',
      'INSTANCE_BUSY', 'STORAGE_INSUFFICIENT_SPACE', 'STORAGE_RESTORE_RECOVERY_REQUIRED', 'JAVA_VERSION_MAJOR_MISMATCH', 'JAVA_RUNTIME_NOT_FOUND'].includes(error.code)) throw error;
    throw new ApiError('CLONE_FAILED', error.code === 'ENOSPC' ? '磁盘空间不足，请清理后重试' : '克隆失败，请检查源文件、核心凭证和 Java 绑定');
  }
}

export function lookupClone({ instances, operations }, sourceId, attemptId) {
  if (!isUuid(attemptId)) throw ERRORS.BAD_REQUEST('克隆请求标识无效');
  const row = instances.db.prepare('SELECT operation_id FROM instance_clone WHERE source_id=? AND request_id=?')
    .get(sourceId, attemptId);
  if (!row) throw ERRORS.OPERATION_NOT_FOUND();
  return operations.get(row.operation_id);
}

export function startClone(services, sourceId, input, { actor, requestId }) {
  const { instances, operations } = services;
  const db = instances.db;
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  const { port = null, copyWorld = false, attemptId } = input ?? {};
  if (!name || name.length > 80 || /[\x00-\x1f]/.test(name)) throw ERRORS.INSTANCE_NAME_INVALID();
  if (!isUuid(attemptId) || typeof copyWorld !== 'boolean'
      || port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) throw ERRORS.BAD_REQUEST('请检查克隆请求和端口范围');
  const digest = createHash('sha256').update(JSON.stringify({ name, port, copyWorld })).digest('hex');
  const prior = db.prepare('SELECT * FROM instance_clone WHERE source_id=? AND request_id=?').get(sourceId, attemptId);
  if (prior) {
    if (prior.input_hash !== digest) throw ERRORS.CONFLICT('同一克隆请求的参数已变更');
    return operations.get(prior.operation_id);
  }
  const snapshot = sourceFor(services, sourceId, copyWorld);
  const { source } = snapshot;
  if (source.name === name) throw ERRORS.INSTANCE_NAME_INVALID('请为副本选择不同的名称');
  if (db.prepare('SELECT 1 FROM instance_clone WHERE source_id=? AND pending=1').get(sourceId)) {
    throw ERRORS.CONFLICT('已有克隆任务或暂存目录待清理，请查看实例任务');
  }
  if (port && instances.findByPort(port)) throw ERRORS.INSTANCE_PORT_CONFLICT(port, 'existing-instance');
  const id = uuidv7();
  const op = operations.create({ kind: 'instance.clone', instanceId: sourceId,
    writeCompanion: opId => db.prepare(`INSERT INTO instance_clone(operation_id,source_id,request_id,input_hash,target_id)
      VALUES (?,?,?,?,?)`).run(opId, sourceId, attemptId, digest, id) });
  const loaderSnapshot = snapshot.loaderJava === null ? null : JSON.stringify(snapshot);
  operations.start(op, ctx => execute(services, { id, sourceId, opId: op.id, actor, requestId, name, port, copyWorld, loaderSnapshot }, ctx));
  return operations.view(op);
}
