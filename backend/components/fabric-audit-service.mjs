import { ApiError } from '../core/errors.js';
import { auditInstance } from './component-audit-service.mjs';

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

function fabric(services, instance) {
  if (instance.core !== 'fabric' || (instance.loader && !['fabric', 'fabric-loader'].includes(instance.loader))) {
    throw new ApiError('FABRIC_AUDIT_UNSUPPORTED', '只有 Fabric 实例可以检查 Fabric 模组。', { status: 409 });
  }
  const instanceId = instance.id;
  const receipt = services.coreReceipts?.getActive(instanceId);
  const binding = services.bindings?.activeForInstance(instanceId);
  const versions = { gameVersion: numericVersion(instance.mcVersion), loaderVersion: loaderFor(instance, receipt),
    javaMajor: boundMajor(binding) };
  return { versions, revision: [binding?.id, receipt?.id, versions] };
}

export function auditFabricInstance(services, dataDir, instanceId, signal) {
  return auditInstance(services, dataDir, instanceId, signal, { plugins: false, inspect: fabric });
}
