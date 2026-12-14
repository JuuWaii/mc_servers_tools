import { ApiError } from '../core/errors.js';
import { managedLoaderSpec } from '../runtime/managed-loader-spec.js';
import { auditInstance } from './component-audit-service.mjs';

const numeric = value => typeof value === 'string' && /^\d{1,6}(?:\.\d{1,6}){1,4}$/.test(value) ? value : null;

function forge(services, instance) {
  const { core, loader, mcVersion } = instance;
  if (!['forge', 'neoforge'].includes(core) || (loader && loader !== core)) {
    throw new ApiError('FORGE_AUDIT_UNSUPPORTED', '只有 Forge 和 NeoForge 实例可以进行此检查。', { status: 409 });
  }
  // A pack may pin its loader before the first install. Once installed the
  // active receipt must agree. Never substitute the default build for "latest".
  const receipt = services.coreReceipts?.getActive(instance.id);
  const versions = { core, gameVersion: numeric(mcVersion), loaderVersion: numeric(instance.loaderVersion) };
  if (receipt) {
    const spec = managedLoaderSpec(core, mcVersion, versions.loaderVersion);
    if (receipt.provider !== core || receipt.gameVersion !== mcVersion || !spec ||
        receipt.artifactSourceUrl !== spec.installerUrl) versions.loaderVersion = null;
    if (receipt.gameVersion !== mcVersion) versions.gameVersion = null;
  }
  return { versions, revision: [receipt?.id, versions] };
}

export function auditForgeInstance(services, dataDir, instanceId, signal) {
  return auditInstance(services, dataDir, instanceId, signal, { kind: 'forge', inspect: forge });
}
