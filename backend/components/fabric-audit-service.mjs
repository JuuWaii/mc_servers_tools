// This is an on-demand observation. Never take a mutation lock that could
// delay startup, and never pass sessions, database handles or URLs to the worker.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ApiError, ERRORS } from '../core/errors.js';

const unavailable = () => new ApiError('FABRIC_AUDIT_UNAVAILABLE', '暂时无法安全检查模组，请稍后重试。', { status: 503 });
const changed = () => new ApiError('FABRIC_AUDIT_CHANGED', '实例或模组发生变化，或目录含链接。请确认目录正常、文件不再变动后重试。', { status: 409 });
const numericVersion = value => typeof value === 'string' && /^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(value) ? value : null;

function loaderFor(instance, receipt) {
  if (!receipt) return numericVersion(instance.loaderVersion);
  // The installed launcher can be more specific than "latest" or a pack's
  // original loader. Do not guess from the installer version or the JAR name.
  if (receipt.provider !== 'fabric' || receipt.gameVersion !== instance.mcVersion) return null;
  const source = receipt.artifactSourceUrl;
  const match = typeof source === 'string' && source.length < 256 &&
    /^https:\/\/meta\.fabricmc\.net\/v2\/versions\/loader\/([\d.]+)\/([\d.]+)\/[\d.]+\/server\/jar$/.exec(source);
  return match && match[1] === instance.mcVersion ? numericVersion(match[2]) : null;
}

function boundMajor(binding) {
  const version = binding?.resolvedVersion;
  const match = typeof version === 'string' && version.length <= 64 &&
    /^(?:1\.)?([1-9]\d{0,2})(?:\.\d{1,6}){0,3}(?:_\d+)?(?:[-+][0-9a-zA-Z.-]{1,32})?$/.exec(version);
  return match ? Number(match[1]) : null;
}

function snapshot(services, dataDir, instanceId) {
  const instance = services.instances.get(instanceId);
  if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
  if (instance.core !== 'fabric' || (instance.loader && !['fabric', 'fabric-loader'].includes(instance.loader))) {
    throw new ApiError('FABRIC_AUDIT_UNSUPPORTED', '只有 Fabric 实例可以检查 Fabric 模组。', { status: 409 });
  }
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(instanceId) || instance.id !== instanceId ||
      instance.rootDir !== join(dataDir, 'instances', instanceId)) throw unavailable();
  if (!['stopped', 'crashed', 'running'].includes(instance.state) ||
      services.instances.db?.prepare('SELECT 1 FROM instance_operation_lock WHERE instance_id=?').get(instanceId)) {
    throw new ApiError('FABRIC_AUDIT_BUSY', '实例正在处理其他操作，请等待完成后再检查。', { status: 409 });
  }
  const receipt = services.coreReceipts?.getActive(instanceId);
  const binding = services.bindings?.activeForInstance(instanceId);
  const versions = { gameVersion: numericVersion(instance.mcVersion), loaderVersion: loaderFor(instance, receipt),
    javaMajor: boundMajor(binding) };
  return {
    versions,
    revision: JSON.stringify([instance.createdAtMs, instance.updatedAtMs, instance.state,
      instance.loader, instance.loaderVersion, instance.javaBindingId, binding?.id, receipt?.id, versions]),
  };
}

// One small, short-lived worker across all callers. A timeout or disconnection
// cancels the work, but the slot is released only once the worker has exited.
let active = false;
function scan(input, signal) {
  if (active) throw ERRORS.RATE_LIMITED('正在检查模组，请稍后重试。');
  if (signal.aborted) throw unavailable();
  const worker = new Worker(new URL('./fabric-audit-worker.mjs', import.meta.url), {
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
    const timer = setTimeout(() => stop(new ApiError('FABRIC_AUDIT_TIMEOUT',
      '模组检查超时，本次未得出结论。请稍后重试。', { status: 503 })), 8000);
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

export async function auditFabricInstance(services, dataDir, instanceId, signal) {
  try {
    const start = snapshot(services, dataDir, instanceId);
    const audit = await scan({ dataDir, instanceId, versions: start.versions }, signal);
    if (snapshot(services, dataDir, instanceId).revision !== start.revision) throw changed();
    return audit;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw unavailable();
  }
}
