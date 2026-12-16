// A prerequisite is an explicitly selected, new Modrinth project. Never use
// an install-or-upgrade lookup, a filename guess or a client-supplied URL.
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { fileChecks } from '../runtime/client-pack/inventory.js';
import { catalogFailure } from '../sources/catalog-feedback.mjs';
import { getProject, getVersions } from '../sources/providers/modrinth.mjs';
import { describeVerifiedComponent, loadersFor, publication } from './updates.mjs';

const conflict = (code, message) => new ApiError(code, message, { status: 409 });
const changed = () => conflict('COMPONENT_STATE_DRIFT', '实例或组件记录已变化，无法确认前置尚未安装，请刷新后重试。');
const stale = () => conflict('MARKETPLACE_PLAN_STALE', '未能核实所选前置的官方项目、版本或兼容文件，请重新查看安装计划。');
const exists = () => conflict('COMPONENT_PROJECT_EXISTS', '此项目已有安装记录。请在已安装组件或导入记录中核对版本和启用状态，前置安装不会覆盖已有项目。');
const validId = value => typeof value === 'string' && /^[A-Za-z0-9]{8}$/.test(value);

function checkIdentity(row, projectId, evidence) {
  const upstream = row.artifact?.upstream;
  const url = row.artifact?.url ?? row.downloads?.[0];
  const slug = evidence?.slug;
  if (row.id === 'modrinth:' + projectId || row.project?.id === projectId ||
      row.projectId === projectId || upstream?.projectId === projectId ||
      (slug && row.source === 'modrinth' && row.project?.slug === slug) ||
      (typeof url === 'string' && url.startsWith('https://cdn.modrinth.com/data/' + projectId + '/versions/')) ||
      evidence?.versions.has(upstream?.versionId)) throw exists();
}

// mrpack receipts contain hashes of the actual installed files, including
// overrides. Do not follow their paths or send any part of a receipt upstream.
function checkReceipts(index, imported, projectId, evidence, downloadedSha256) {
  for (const [id, row] of Object.entries(index.components)) {
    if (id === 'modrinth:' + projectId || (evidence?.slug && id === 'modrinth:' + evidence.slug)) throw exists();
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw changed();
    checkIdentity(row, projectId, evidence);
  }
  for (const row of imported) {
    checkIdentity(row, projectId, evidence);
    if (!evidence) continue;
    // Server zip receipts only have SHA-256. Modrinth usually supplies
    // SHA-1/SHA-512, so the exact SHA-256 may first be known under the lock.
    if (downloadedSha256 && row.sha256 === downloadedSha256) throw exists();
    if (!evidence.includesImports) throw changed();
    for (const algorithm of ['sha512', 'sha256', 'sha1']) {
      const hash = row[algorithm] ?? row.hashes?.[algorithm];
      if (typeof hash === 'string' && evidence.hashes.has(hash.toLowerCase())) throw exists();
    }
  }
}

async function inventory(root, projectId, signal, evidence, downloadedSha256) {
  const checks = fileChecks(signal);
  const recheck = async () => {
    try { await checks.recheck(); }
    catch { signal.throwIfAborted(); throw changed(); }
  };
  try {
    // Track absent records too. Creating mods/ or plugins/ while staging is
    // legitimate, but the component index and import receipt must stay put.
    const dir = join(root, '.mc-components');
    const record = join(dir, 'index.json');
    const imported = join(root, '.mc-import.json');
    await checks.inspect(dir, true);
    const index = await checks.inspect(record)
      ? await checks.read(record, 8 * 1024 ** 2, 'json') : { schemaVersion: 1, components: {} };
    if (!index?.components || (index.schemaVersion !== undefined && index.schemaVersion !== 1) ||
        typeof index.components !== 'object' || Array.isArray(index.components) ||
        Object.keys(index.components).length > 4096) throw changed();
    let files = [];
    if (await checks.inspect(imported)) {
      const info = await checks.read(imported, 8 * 1024 ** 2, 'json');
      const directory = ['directory', 'desktop-directory'].includes(info?.source?.kind);
      const rows = directory && info.files === undefined ? [] : info?.files;
      if (!Array.isArray(rows) || rows.length > 65536 || rows.some(row => typeof row?.path !== 'string')) throw changed();
      files = rows.filter(row => /^(mods|plugins)\/[^/\\]+\.jar(?:\.disabled)?$/i.test(row.path));
    }
    checkReceipts(index, files, projectId, evidence, downloadedSha256);
    await recheck();
    return { index, recheck, hasImports: files.length > 0 };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ApiError) throw error;
    throw changed();
  }
}

function identify(project, versions, includesImports) {
  const hashes = new Set();
  const ids = new Set();
  for (const row of versions) {
    if (row?.project_id !== project.id || !validId(row.id)) throw stale();
    if (ids.has(row.id)) throw stale();
    ids.add(row.id);
    if (!includesImports) continue;
    if (!Array.isArray(row.files)) throw stale();
    for (const file of row.files) {
      for (const hash of [file?.hashes?.sha512, file?.hashes?.sha256, file?.hashes?.sha1]) {
        if (typeof hash === 'string' && /^(?:[a-f0-9]{128}|[a-f0-9]{64}|[a-f0-9]{40})$/i.test(hash)) hashes.add(hash.toLowerCase());
      }
    }
  }
  return { slug: project.slug, versions: ids, hashes, includesImports };
}

function latestRelease(versions, mcVersion, loaders) {
  // A snapshot or beta may be first in the API response. Order only by
  // official publication time, never by a version string or response order.
  let newest = null, latest = -Infinity, ambiguous = false;
  for (const row of versions) {
    if (row.version_type !== 'release' || row.status !== 'listed' ||
        !Array.isArray(row.game_versions) || !row.game_versions.includes(mcVersion) ||
        !Array.isArray(row.loaders) || !row.loaders.some(loader => loaders.includes(loader)) ||
        !Array.isArray(row.files) || !row.files.some(file => typeof file?.filename === 'string' &&
          file.filename.toLowerCase().endsWith('.jar') && file.env?.server !== 'unsupported')) continue;
    const time = publication(row.date_published);
    if (time === latest) ambiguous = true;
    if (time > latest) {
      newest = row;
      latest = time;
      ambiguous = false;
    }
  }
  if (ambiguous) throw stale();
  return newest;
}

export async function resolvePrerequisite(body, instance, dataDir, opts) {
  const { projectIdOrSlug: projectId, versionId, kind } = body;
  const { signal } = opts;
  const { id, mcVersion, core } = instance;
  const loaders = loadersFor({ core: core?.type, loader: core?.loader }, kind);
  if (!mcVersion || !loaders.length) throw stale();
  if (!isUuid(id) || instance.isolation?.rootDir !== join(dataDir, 'instances', id)) throw changed();
  const root = join(await realpath(dataDir).catch(() => { throw changed(); }), 'instances', id);
  const initial = await lstat(root).catch(() => null);
  if (!initial?.isDirectory() || await realpath(root).catch(() => null) !== root) throw changed();
  const { hasImports } = await inventory(root, projectId, signal);
  const official = { ...opts, allowedHosts: ['api.modrinth.com'] };
  let project, versions;
  try {
    project = await getProject(projectId, official);
    if (!validId(project?.id)) throw catalogFailure(stale(), null, 'modrinth', 'project');
    if (project.id !== projectId || project.status !== 'approved' ||
        !['required', 'optional'].includes(project.server_side)) throw stale();
    // Only imported jars require release hashes outside this loader/game.
    // Use the same bounded official listing and filter locally in that case.
    versions = await getVersions(projectId, {
      ...(!hasImports && { loaders, gameVersions: [mcVersion] }), opts: official,
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ApiError) throw error;
    throw catalogFailure(conflict('COMPONENT_METADATA_UNAVAILABLE', '暂时无法获取前置的官方版本信息，请稍后重试。'), error);
  }
  if (!Array.isArray(versions)) throw catalogFailure(stale(), null, 'modrinth', 'versions');
  const evidence = identify(project, versions, hasImports);
  let version, resolved;
  try {
    version = versionId ? versions.find(row => row.id === versionId) : latestRelease(versions, mcVersion, loaders);
  } catch { throw stale(); }
  if (!version && !versionId) throw conflict('COMPONENT_RELEASE_NOT_FOUND',
    '没有找到适合此实例的公开正式版前置，请核对项目、核心和游戏版本。');
  try {
    resolved = describeVerifiedComponent(project, version, kind, instance, loaders);
    if (!resolved.version.dependencies.every(dep => dep && typeof dep === 'object' && !Array.isArray(dep))) throw stale();
  }
  catch { throw stale(); }
  const checkRoot = async () => {
    const current = await lstat(root).catch(() => null);
    if (initial.dev !== current?.dev || initial.ino !== current?.ino || await realpath(root).catch(() => null) !== root) throw changed();
  };
  const read = async downloadedSha256 => {
    await checkRoot();
    const snapshot = await inventory(root, projectId, signal, evidence, downloadedSha256);
    return { index: snapshot.index, recheck: async () => {
      await checkRoot();
      await snapshot.recheck();
    } };
  };
  return { resolved, read };
}
