// Only the public IDs in a matching Modrinth receipt can reach the provider.
// No arbitrary filenames, hashes, URLs or user-supplied search terms leave here.
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { ApiError, ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { fileChecks } from '../runtime/client-pack/inventory.js';
import { publicFile } from '../runtime/client-pack/modrinth.js';
import { withMetadataCleanup } from '../sources/http.mjs';
import { describeComponent, getProject, getVersions, pluginLoadersFor } from '../sources/providers/modrinth.mjs';
import { MOD_CORES, preflightComponent } from './preflight.mjs';
import { dependencyCheck } from './dependencies.mjs';
import { hasUpgradeBaseline, removalRevision } from './install.mjs';

const ID = /^[A-Za-z0-9]{8}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SHA512 = /^[a-f0-9]{128}$/;
const MAX_JAR = 64 * 1024 ** 2; // same as verified rollback
const active = new Set();
const stale = () => new ApiError('COMPONENT_UPDATE_STALE', '组件、实例或官方版本已变更，请重新检查更新。', { status: 409 });
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value);
const supported = value => value === 'required' || value === 'optional';

function ensure(ok) {
  if (!ok) throw stale();
}

function target(services, dataDir, instanceId) {
  const row = services.instances.get(instanceId);
  if (!row || row.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
  ensure(isUuid(instanceId) && instanceId === instanceId.toLowerCase() && row.id === instanceId &&
    row.rootDir === join(dataDir, 'instances', instanceId));
  const { core, coreVersion, loader, loaderVersion, mcVersion, createdAtMs } = row;
  return { core, loader, mcVersion, stamp: JSON.stringify([core, coreVersion, loader, loaderVersion, mcVersion, createdAtMs]) };
}

async function inventory(checks, dataDir, id) {
  const root = join(await realpath(dataDir), 'instances', id);
  ensure(await checks.inspect(root, true));
  const dir = join(root, '.mc-components');
  if (!await checks.inspect(dir, true)) return { root, installed: {} };
  const index = await checks.read(join(dir, 'index.json'), 8 * 1024 ** 2, 'json');
  ensure(index?.schemaVersion === 1 && index.components && typeof index.components === 'object' &&
    !Array.isArray(index.components) && Object.keys(index.components).length <= 4096);
  return { root, installed: index.components };
}

export function loadersFor(instance, kind) {
  const { core, loader } = instance;
  if (kind === 'plugin') return pluginLoadersFor(core);
  if (kind === 'mod' && MOD_CORES.has(core) && (!loader || loader === core || loader === core + '-loader')) return [core];
  return [];
}

async function verifyLocal(checks, root, entry, componentId) {
  const artifact = entry.artifact;
  const projectId = entry.project?.id;
  const versionId = artifact?.upstream?.versionId;
  ensure(entry.id === componentId && entry.source === 'modrinth' && componentId === 'modrinth:' + projectId &&
    valid(ID, projectId) && valid(ID, versionId) && artifact.upstream.projectId === projectId &&
    valid(SHA256, entry.sha256) && typeof entry.enabled === 'boolean' && !entry.unverified &&
    entry.descriptor?.environment !== 'client' && hasUpgradeBaseline(entry));
  const source = publicFile(artifact.url);
  ensure(source.project === projectId && source.version === versionId && source.filename === artifact.fileName);
  const dir = entry.kind === 'plugin' ? 'plugins' : 'mods';
  ensure(valid(/^[^/\\\p{C}]{1,240}\.jar$/iu, entry.file) && !entry.file.startsWith('.') &&
    entry.path === dir + '/' + entry.file + (entry.enabled ? '' : '.disabled'));
  ensure(await checks.inspect(join(root, dir), true));
  const actual = await checks.read(join(root, entry.path), MAX_JAR, 'mod');
  ensure(actual && actual.sha256 === entry.sha256 && actual.size === entry.size &&
    artifact.size === actual.size && artifact.hashes?.sha512 === actual.sha512 &&
    artifact.hashes.sha1 === actual.sha1 && (!artifact.hashes.sha256 || artifact.hashes.sha256 === actual.sha256));
  return { projectId, versionId, actual };
}

export function publication(value) {
  // Modrinth timestamps are ISO instants. Reject rolled dates and ambiguous local time.
  ensure(valid(/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/, value));
  const ms = Date.parse(value);
  ensure(Number.isFinite(ms) && ms <= Date.now() && new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10));
  return ms;
}

export function describeVerifiedComponent(project, version, kind, instance, loaders) {
  ensure(valid(ID, version.id) && version.project_id === project.id && version.status === 'listed' &&
    Array.isArray(version.loaders) && version.loaders.some(l => loaders.includes(l)) &&
    Array.isArray(version.game_versions) && version.game_versions.includes(instance.mcVersion) &&
    Array.isArray(version.files) && version.files.length <= 128 &&
    version.files.every(file => file && (file.primary === undefined || typeof file.primary === 'boolean')) &&
    Array.isArray(version.dependencies) &&
    version.dependencies.length <= 256);
  const resolved = describeComponent(project, version, {
    fileExtension: '.jar', gameVersion: instance.mcVersion, requireUnique: true,
  });
  const { artifact } = resolved;
  const address = publicFile(artifact.url);
  ensure(address.project === project.id && address.version === version.id && address.filename === artifact.fileName);
  const files = version.files.filter(f => f.url === artifact.url);
  ensure(files.length === 1 && files[0].file_type == null &&
    (files[0].env?.server === undefined || supported(files[0].env.server)) &&
    resolved.kind === kind && Number.isSafeInteger(artifact.size) && artifact.size > 0 && artifact.size <= MAX_JAR &&
    valid(/^[a-f0-9]{40}$/, artifact.hashes.sha1) && valid(SHA512, artifact.hashes.sha512) &&
    (!artifact.sha256 || valid(SHA256, artifact.sha256)));
  return resolved;
}

function chooseUpdate({ project, versions, proof, entry, instance, installed, loaders }) {
  const { projectId, versionId, actual } = proof;
  ensure(project?.id === projectId && project.status === 'approved' && supported(project.server_side) &&
    Array.isArray(versions) && versions.length <= 4096);
  const matches = versions.filter(row => row?.id === versionId);
  ensure(matches.length === 1 && ['release', 'beta', 'alpha'].includes(matches[0].version_type));
  const current = matches[0];
  const { artifact } = describeVerifiedComponent(project, current, entry.kind, instance, loaders);
  ensure(artifact.hashes.sha512 === actual.sha512 && artifact.hashes.sha1 === actual.sha1 &&
    artifact.size === actual.size && (!artifact.sha256 || artifact.sha256 === actual.sha256));
  // A label is not an ordering relation. Compare only instants within the
  // verified project, target and loader. Never roll back past a re-release.
  const baseline = publication(current.date_published);
  let latest = baseline;
  let best = null;
  let ambiguous = false;
  for (const row of versions) {
    if (row === current || row?.version_type !== 'release' || row.project_id !== projectId ||
        row.status !== 'listed' || !Array.isArray(row.loaders) || !row.loaders.some(l => loaders.includes(l)) ||
        !Array.isArray(row.game_versions) || !row.game_versions.includes(instance.mcVersion)) continue;
    ensure(Array.isArray(row.files) && row.files.length > 0 && row.files.length <= 128);
    if (!row.files.some(file => typeof file.filename === 'string' &&
        file.filename.toLowerCase().endsWith('.jar') && file.env?.server !== 'unsupported')) continue;
    const at = publication(row.date_published);
    if (at < latest || at === baseline) continue;
    if (at === latest) { ambiguous = true; continue; }
    latest = at;
    best = row;
    ambiguous = false;
  }
  if (!best) return null;
  ensure(!ambiguous && versions.filter(row => row?.id === best.id).length === 1);
  const resolved = describeVerifiedComponent(project, best, entry.kind, instance, loaders);
  const next = resolved.artifact;
  if (next.hashes.sha512 === actual.sha512) {
    ensure(next.size === actual.size && next.hashes.sha1 === actual.sha1 && (!next.sha256 || next.sha256 === actual.sha256));
    return null;
  }
  ensure(next.hashes.sha1 !== actual.sha1 && next.sha256 !== actual.sha256);
  ensure(valid(/^[^\p{C}/\\]{1,128}$/u, best.version_number) && best.version_number.trim() &&
    !best.version_number.includes('://'));
  const pre = preflightComponent({ kind: entry.kind,
    instance: { core: instance.core, loader: entry.kind === 'mod' ? loaders[0] : null, mcVersion: instance.mcVersion },
    project: { loaders: resolved.loaders, gameVersions: resolved.gameVersions, foliaCompatible: resolved.loaders.includes('folia') },
    file: next.hashes, env: resolved.fileEnv });
  ensure(pre.ok && !dependencyCheck({ dependencies: best.dependencies, installed, selfProjectId: projectId }).blockers.length);
  return { resolved, candidate: { projectId, versionId: best.id, version: best.version_number,
    publishedAt: new Date(latest).toISOString(), size: next.size, sha512: next.hashes.sha512 } };
}

async function inspectOne(ctx, componentId) {
  const { services, root, installed, instance, checks, signal, authorize, expected } = ctx;
  const result = status => ({ item: { componentId, status } });
  const entry = Object.hasOwn(installed, componentId) ? installed[componentId] : null;
  if (!entry) return result('unverified');
  const loaders = loadersFor(instance, entry.kind);
  if (entry.source !== 'modrinth' || !loaders.length) return result('unsupported');
  if (!valid(/^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/, instance.mcVersion)) return result('unverified');
  let proof;
  try {
    proof = await verifyLocal(checks, root, entry, componentId);
    if (expected && expected.expectedCurrentSha256 !== proof.actual.sha256) throw stale();
  } catch { return result('unverified'); }
  const { resolver, requestImpl } = services.marketplaceModrinthOptions ?? {};
  const opts = { resolver, requestImpl, signal, allowedHosts: ['api.modrinth.com'], timeoutMs: 8000 };
  authorize();
  let project, versions;
  try {
    project = await getProject(proof.projectId, opts);
  } catch { return result('unavailable'); }
  if (project?.id !== proof.projectId) return result('unverified');
  if (project.status !== 'approved') return result('unavailable');
  if (!supported(project.server_side)) return result('unverified');
  authorize();
  try {
    versions = await getVersions(proof.projectId, { loaders, gameVersions: [instance.mcVersion], opts });
  } catch { return result('unavailable'); }
  try {
    const match = chooseUpdate({ project, versions, proof, entry, instance, installed, loaders });
    if (!match) return result('current');
    const item = { componentId, status: 'available', currentSha256: proof.actual.sha256, candidate: match.candidate };
    if (!expected) return { item };
    const guard = { componentId, revision: removalRevision(entry), stamp: instance.stamp, enabled: entry.enabled };
    return { item, guard, resolved: match.resolved, previous: entry };
  } catch { return result('unverified'); }
}

export function checkedUpgrade(body) {
  if (!body || Array.isArray(body) || typeof body !== 'object') throw ERRORS.BAD_REQUEST();
  if (!['expectedSha512', 'expectedCurrentSha256', 'confirm'].some(key => Object.hasOwn(body, key))) return false;
  if (Object.keys(body).length !== 4 || body.confirm !== true || !valid(ID, body.versionId) ||
      !valid(SHA512, body.expectedSha512) || !valid(SHA256, body.expectedCurrentSha256)) {
    throw ERRORS.BAD_REQUEST('请完整确认目标版本、目标 SHA-512 和当前文件 SHA-256。');
  }
  return true;
}

export async function checkComponentUpdates({ services, dataDir, instanceId, componentIds, signal, authorize, expected }) {
  if (!Array.isArray(componentIds) || !componentIds.length || componentIds.length > 16 ||
      new Set(componentIds).size !== componentIds.length ||
      !componentIds.every(id => valid(/^[a-zA-Z0-9:._-]{1,256}$/, id))) {
    throw ERRORS.BAD_REQUEST('请一次选择 1 至 16 个不同的组件。');
  }
  if (active.has(instanceId) || active.size >= 2) throw ERRORS.RATE_LIMITED('已有组件更新检查在进行，请稍后重试。');
  active.add(instanceId);
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(45_000);
  const combined = AbortSignal.any([signal, stop.signal, deadline]);
  const guard = () => {
    if (services.isClosing?.() || signal.aborted) throw ERRORS.FORBIDDEN();
    authorize();
  };
  try {
    guard();
    const instance = target(services, dataDir, instanceId);
    const checks = fileChecks(combined);
    let local;
    try { local = await inventory(checks, dataDir, instanceId); }
    catch {
      guard();
      if (expected) throw stale();
      return { items: componentIds.map(componentId => ({ componentId, status: 'unverified' })) };
    }
    const ctx = { ...local, services, instance, checks, signal: combined, authorize: guard, expected };
    const results = [];
    let cursor = 0;
    async function worker() {
      while (cursor < componentIds.length && !combined.aborted) {
        const index = cursor++;
        results[index] = await inspectOne(ctx, componentIds[index]);
      }
    }
    await withMetadataCleanup(combined, async () => {
      const workers = [worker(), worker()];
      try { await Promise.all(workers); }
      catch (error) {
        stop.abort();
        await Promise.allSettled(workers);
        throw error;
      }
    });
    guard();
    if (deadline.aborted) throw new ApiError('COMPONENT_UPDATE_TIMEOUT', '检查超时，请减少组件数量后再试。', { status: 503 });
    try { await checks.recheck(); } catch { throw stale(); }
    guard();
    ensure(target(services, dataDir, instanceId).stamp === instance.stamp);
    if (!expected) return { items: results.map(result => result.item) };
    const result = results[0];
    if (result.item.status === 'unavailable') throw new ApiError('COMPONENT_UPDATE_UNAVAILABLE',
      '暂时无法核对官方版本，请稍后重试。', { status: 502 });
    ensure(result.guard && result.item.candidate.versionId === expected.versionId &&
      result.item.candidate.sha512 === expected.expectedSha512);
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw stale();
  } finally {
    active.delete(instanceId);
  }
}

// Called inside the existing durable component lock, after the download.
// No metadata request or other network activity is made under this lock.
export async function recheckUpgrade({ services, dataDir, instanceId, signal, guard }) {
  try {
    ensure(target(services, dataDir, instanceId).stamp === guard.stamp);
    const checks = fileChecks(signal);
    const { installed, root } = await inventory(checks, dataDir, instanceId);
    const entry = installed[guard.componentId];
    ensure(entry && removalRevision(entry) === guard.revision);
    await verifyLocal(checks, root, entry, guard.componentId);
    await checks.recheck();
    ensure(target(services, dataDir, instanceId).stamp === guard.stamp);
    return installed;
  } catch { throw stale(); }
}
