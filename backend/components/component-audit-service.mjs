// This is an on-demand observation. Never take a mutation lock that could
// delay startup, and never pass sessions, database handles or URLs to the worker.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ApiError, ERRORS } from '../core/errors.js';
import { BUKKIT_CORES, MOD_CORES } from './preflight.mjs';

function errors(kind) {
  const name = kind === 'mac' ? 'Mac 原生库' : kind === 'plugin' ? '插件' : '模组';
  const error = (type, message, status) => new ApiError(kind.toUpperCase() + '_AUDIT_' + type, message, { status });
  return {
    unavailable: () => error('UNAVAILABLE', '暂时无法安全检查' + name + '，请稍后重试。', 503),
    changed: () => error('CHANGED', '实例或' + name + '发生变化，或目录含链接。请确认目录正常、文件不再变动后重试。', 409),
    busy: () => error('BUSY', '实例正在处理其他操作，请等待完成后再检查。', 409),
    timeout: () => error('TIMEOUT', name + '检查超时，本次未得出结论。请稍后重试。', 503),
  };
}

function snapshot(services, dataDir, instanceId, inspect, errors) {
  const instance = services.instances.get(instanceId);
  if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(instanceId) || instance.id !== instanceId ||
      instance.rootDir !== join(dataDir, 'instances', instanceId)) throw errors.unavailable();
  if (!['stopped', 'crashed', 'running'].includes(instance.state) ||
      services.instances.db?.prepare('SELECT 1 FROM instance_operation_lock WHERE instance_id=?').get(instanceId)) {
    throw errors.busy();
  }
  const details = inspect(services, instance);
  return {
    versions: details.versions,
    revision: JSON.stringify([instance.createdAtMs, instance.updatedAtMs, instance.state, instance.core,
      instance.mcVersion, instance.loader, instance.loaderVersion, instance.javaBindingId, details.revision]),
  };
}

// One small, short-lived worker across all callers. A timeout or disconnection
// cancels the work, but the slot is released only once the worker has exited.
let active = false;
function scan(input, signal, { unavailable, changed, timeout }) {
  if (active) throw ERRORS.RATE_LIMITED('正在检查组件，请稍后重试。');
  if (signal.aborted) throw unavailable();
  const worker = new Worker(new URL('./component-audit-worker.mjs', import.meta.url), {
    workerData: input, env: {}, execArgv: [], trackUnmanagedFds: true,
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 8 },
  });
  active = true;
  return new Promise((resolve, reject) => {
    let result;
    const stop = error => {
      reject(error);
      void worker.terminate().catch(() => {});
    };
    const cancel = () => stop(unavailable());
    const timer = setTimeout(() => stop(timeout()), 8000);
    signal.addEventListener('abort', cancel, { once: true });
    worker.once('message', value => { result = value; });
    worker.once('error', () => reject(unavailable()));
    worker.once('exit', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      active = false;
      if (code !== 0 || !result) return reject(unavailable());
      if (result.changed) return reject(changed());
      if (!result.audit) return reject(unavailable());
      resolve(result.audit);
    });
  });
}

function plugin(_, instance) {
  if (!BUKKIT_CORES.has(instance.core)) {
    throw new ApiError('PLUGIN_AUDIT_UNSUPPORTED', '只有 Paper、Purpur 和 Folia 实例可以检查插件。', { status: 409 });
  }
  return { versions: { folia: instance.core === 'folia' } };
}

function mac(_, instance) {
  const plugins = BUKKIT_CORES.has(instance.core);
  if (!plugins && !MOD_CORES.has(instance.core)) {
    throw new ApiError('MAC_AUDIT_UNSUPPORTED', '此实例不使用插件或模组目录。', { status: 409 });
  }
  return { versions: { plugins } };
}

export function auditMacInstance(services, dataDir, instanceId, signal) {
  return auditInstance(services, dataDir, instanceId, signal, { kind: 'mac', inspect: mac });
}

export function auditPluginInstance(services, dataDir, instanceId, signal) {
  return auditInstance(services, dataDir, instanceId, signal, { kind: 'plugin', inspect: plugin });
}

export async function auditInstance(services, dataDir, instanceId, signal, { kind, inspect }) {
  const failure = errors(kind);
  try {
    const start = snapshot(services, dataDir, instanceId, inspect, failure);
    const audit = await scan({ dataDir, instanceId, kind, versions: start.versions }, signal, failure);
    if (snapshot(services, dataDir, instanceId, inspect, failure).revision !== start.revision) throw failure.changed();
    return audit;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw failure.unavailable();
  }
}
