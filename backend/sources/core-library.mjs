import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ApiError } from '../core/errors.js';
import { CORE_LIBRARY_OPERATION } from '../runtime/operations.js';
import { artifactPath } from './cache.mjs';
import { allowedHostsFor, SOURCE_CATALOG } from './catalog.mjs';
import { catalogFailure } from './catalog-feedback.mjs';
import { downloadArtifact } from './download.mjs';
import { fetchJson, fetchText } from './http.mjs';
import { PROVIDERS } from './index.mjs';
import { runOperation } from './operations.mjs';
import { transferFor } from './transfer-center.mjs';
import { resolveLibraryBuild as resolveFoliaBuild } from './providers/folia.mjs';

const SOURCES = new Set(['mojang', 'paper', 'purpur', 'folia', 'forge', 'neoforge']);
const GAME_VERSION = /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/;
const BUILD = /^\d{1,10}(?:\.\d{1,10}){0,3}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const HASH_LENGTH = { sha256: 64, sha512: 128, sha1: 40, md5: 32 };
// Only objects returned by this process's official resolver can be certified.
// A resume resolves again before admission. Never take this from an HTTP body.
const officialPlans = new WeakMap();

function error(code, message, status = 409) {
  return new ApiError(code, message, { status });
}

function selection(input) {
  const { source, gameVersion, build } = input ?? {};
  if (!SOURCES.has(source) || typeof gameVersion !== 'string' || !GAME_VERSION.test(gameVersion)) {
    throw error('CORE_LIBRARY_UNSUPPORTED', '请选择受支持的核心来源和发行版本。', 400);
  }
  if (build !== undefined && (typeof build !== 'string' || !BUILD.test(build) || (source === 'mojang' && build !== gameVersion))) {
    throw error('CORE_LIBRARY_BUILD_INVALID', '请选择具体构建。', 400);
  }
  return { source, gameVersion, build };
}

export async function coreLibraryBuilds(input) {
  const { source, gameVersion } = selection(input);
  const endpoints = SOURCE_CATALOG[source].endpoints;
  const options = { allowedHosts: [...allowedHostsFor([source])], maxBytes: 4 * 1024 * 1024, timeoutMs: 12_000 };
  let builds;
  try {
    if (source === 'mojang') return [gameVersion];
    if (source === 'paper' || source === 'folia') {
      const { json } = await fetchJson(`https://fill.papermc.io/v3/projects/${source}/versions/${gameVersion}/builds`, options);
      builds = json.filter(entry => entry.downloads?.['server:default']?.checksums?.sha256).map(entry => String(entry.id));
    } else if (source === 'purpur') {
      const { json } = await fetchJson(`${endpoints.projects}/${gameVersion}`, options);
      builds = json.builds.all.map(String);
    } else if (source === 'forge') {
      const { text } = await fetchText(`${endpoints.maven}/net/minecraftforge/forge/maven-metadata.xml`, options);
      builds = [...text.matchAll(/<version>([^<]+)<\/version>/g)].map(([, value]) => value)
        .filter(value => value.startsWith(`${gameVersion}-`)).map(value => value.slice(gameVersion.length + 1));
    } else {
      const { text } = await fetchText(`${endpoints.maven}/maven-metadata.xml`, options);
      builds = [...text.matchAll(/<version>([^<]+)<\/version>/g)].map(([, value]) => value).filter(value => {
        const parts = value.split('.');
        const [major, minor, patch] = parts;
        const game = Number(major) < 26 ? (minor === '0' ? `1.${major}` : `1.${major}.${minor}`)
          : (parts.length === 4 && patch !== '0' ? `${major}.${minor}.${patch}` : `${major}.${minor}`);
        return game === gameVersion;
      });
    }
    return [...new Set(builds.filter(value => typeof value === 'string' && BUILD.test(value)))]
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  } catch (cause) {
    if (cause.detail?.status === 404) return [];
    throw catalogFailure(error('CORE_LIBRARY_BUILDS_UNAVAILABLE', '暂时无法读取官方构建列表，请重试。', 502),
      cause, source, 'builds');
  }
}

function expectedHashes(artifact) {
  return Object.fromEntries(Object.entries(artifact?.hashes ?? {}).filter(([name, value]) =>
    Object.hasOwn(HASH_LENGTH, name) && typeof value === 'string' && /^[a-f0-9]+$/.test(value) && value.length === HASH_LENGTH[name],
  ).sort(([a], [b]) => a.localeCompare(b)));
}

export function cacheKey(artifact) {
  const hashes = expectedHashes(artifact);
  if (!SOURCES.has(artifact?.source) || Object.keys(hashes).length === 0) return null;
  return createHash('sha256').update(JSON.stringify([artifact.source, artifact.url, artifact.size ?? null, hashes])).digest('hex');
}

export async function coreLibraryPlan(input, signal) {
  const target = selection(input);
  if (!target.build) throw error('CORE_LIBRARY_BUILD_INVALID', '请选择具体构建。', 400);
  // NeoForge's provider accepts an exact Maven version; also bind it to the selected game.
  if (target.source === 'neoforge' && !(await coreLibraryBuilds(target)).includes(target.build)) {
    throw error('CORE_LIBRARY_BUILD_INVALID', '构建与所选 Minecraft 版本不匹配。', 400);
  }
  let resolved;
  try {
    const opts = { signal, timeoutMs: 15_000 };
    if (target.source === 'mojang') resolved = await PROVIDERS.mojang(target.gameVersion, opts);
    else if (target.source === 'folia') resolved = await resolveFoliaBuild({ ...target, opts });
    else resolved = await PROVIDERS[target.source]({ ...target, opts });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw catalogFailure(error('CORE_LIBRARY_PLAN_UNAVAILABLE', '无法核验该官方构建，请重新选择或重试。', 502), cause);
  }
  const artifact = resolved.artifact;
  const key = cacheKey(artifact);
  if (!key || resolved.gameVersion !== target.gameVersion || artifact.source !== target.source) {
    throw error('CORE_LIBRARY_CHECKSUM_REQUIRED', '该构建缺少可核验的官方校验值。');
  }
  const plan = { ...target, key, artifact };
  officialPlans.set(plan, resolved.javaMajor ?? null);
  return plan;
}

export function indexPath(cacheRoot, key) {
  return join(dirname(cacheRoot), 'core-library', `${key}.json`);
}

async function recordAt(file, key) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let record;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > 8192) throw Error('unsafe cache record');
    record = JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
  if (record.key !== key || !SHA256.test(record.sha256 ?? '') || !SOURCES.has(record.source) ||
      !GAME_VERSION.test(record.gameVersion ?? '') || !BUILD.test(record.build ?? '') ||
      typeof record.fileName !== 'string' || !/^[a-z0-9._+-]{1,180}$/i.test(record.fileName) ||
      !Number.isSafeInteger(record.size) || record.size < 1 || !Number.isFinite(record.downloadedAtMs)) {
    throw Error('invalid cache record');
  }
  const { source, gameVersion, build, fileName, sha256, size, downloadedAtMs } = record;
  return { key, source, gameVersion, build, fileName, sha256, size, downloadedAtMs };
}

export async function verifyCoreFile(path, sha256, size, hashes, signal, copy = null) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== size || (st.mode & 0o222)) throw Error('unsafe cache blob');
    const digests = new Map(Object.entries({ ...hashes, sha256 }).map(([name, expected]) => [name, { hash: createHash(name), expected }]));
    signal?.throwIfAborted();
    let length = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      length += chunk.length;
      if (length > size) throw Error('cache size changed');
      for (const { hash } of digests.values()) hash.update(chunk);
      if (copy) await copy.writeFile(chunk);
    }
    if (length !== size) throw Error('cache size changed');
    for (const { hash, expected } of digests.values()) if (hash.digest('hex') !== expected) throw Error('cache digest mismatch');
  } finally { await handle.close(); }
  return path;
}

async function cached(options, key) {
  const { artifact, cacheRoot, signal } = options;
  const hashes = expectedHashes(artifact);
  try {
    let record;
    try { record = await recordAt(indexPath(cacheRoot, key), key); } catch {
      if (!hashes.sha256) return null;
      const blob = await lstat(artifactPath(cacheRoot, hashes.sha256));
      record = { sha256: hashes.sha256, size: blob.size };
    }
    if (artifact.size != null && record.size !== artifact.size) return null;
    if (hashes.sha256 && hashes.sha256 !== record.sha256) return null;
    const cachePath = await verifyCoreFile(artifactPath(cacheRoot, record.sha256), record.sha256, record.size, hashes, signal);
    return { ...artifact, verified: true, unverified: false, sha256: record.sha256, size: record.size, cachePath,
      hashes: { ...hashes, sha256: record.sha256 }, finalUrl: artifact.url, verifiedAt: new Date().toISOString(), cacheHit: true };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** Use the same reviewed immutable blob for both the library and instance installs. */
export async function downloadCoreArtifact(options) {
  const key = cacheKey(options.artifact);
  const hit = key && await cached(options, key);
  if (!hit) return downloadArtifact({ timeoutMs: 30_000, idleTimeoutMs: 60_000, ...options });
  transferFor(options.signal)?.recordReceived(0);
  return hit;
}

export async function saveCoreLibraryDownload(plan, options) {
  const { key, source, gameVersion, build } = plan;
  transferFor(options.signal)?.noteLibrary(plan);
  const downloaded = await downloadCoreArtifact({ ...options, artifact: plan.artifact, beforeStore: options.beginCommit,
    librarySelection: { source, gameVersion, build } });
  if (downloaded.cacheHit) {
    options.resumeSlot?.checkResume();
    options.beginCommit();
  }
  const record = { key, source, gameVersion, build, fileName: plan.artifact.fileName,
    sha256: downloaded.sha256, size: downloaded.size, downloadedAtMs: Date.now() };
  const dest = indexPath(options.cacheRoot, key);
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  const staged = `${dest}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    await rename(staged, dest);
  } finally { await rm(staged, { force: true }); }
  return record;
}

export async function listCoreLibrary(cacheRoot) {
  const dir = dirname(indexPath(cacheRoot, 'unused'));
  const entries = await readdir(dir).catch(cause => { if (cause.code === 'ENOENT') return []; throw cause; });
  const items = [];
  for (const name of entries) {
    const key = name.slice(0, -5);
    if (!name.endsWith('.json') || !SHA256.test(key)) continue;
    try {
      const record = await recordAt(join(dir, name), key);
      const blob = await lstat(artifactPath(cacheRoot, record.sha256));
      items.push({ ...record, available: blob?.isFile() === true && blob.nlink === 1 && blob.size === record.size && !(blob.mode & 0o222) });
    } catch { /* Ignore invalid records. */ }
  }
  return items.sort((a, b) => b.downloadedAtMs - a.downloadedAtMs);
}

export async function readCoreLibraryEntry(cacheRoot, key) {
  if (!SHA256.test(key ?? '')) return null;
  try { return await recordAt(indexPath(cacheRoot, key), key); }
  catch { return null; }
}

export async function verifyCoreLibraryEntry(cacheRoot, key, signal) {
  if (!SHA256.test(key ?? '')) throw error('CORE_LIBRARY_KEY_INVALID', '校验记录标识不合法。', 400);
  try {
    const record = await recordAt(indexPath(cacheRoot, key), key);
    await verifyCoreFile(artifactPath(cacheRoot, record.sha256), record.sha256, record.size, {}, signal);
    return { key, sha256: record.sha256, verified: true };
  } catch { throw error('CORE_LIBRARY_VERIFY_FAILED', '缓存文件缺失或校验失败。'); }
}

export function assertCoreLibraryIdle(operations) {
  if (operations.activeLibraryOperation(CORE_LIBRARY_OPERATION)) {
    throw error('CORE_LIBRARY_BUSY', '已有核心下载任务。');
  }
}

/** Both library entry points use the same admission, verification and commit
 * path. A direct resume has already re-resolved the official plan immediately
 * before admission. It must never resolve a different target in the queue. */
export function startCoreLibrary(body, { services, dataDir, actor, resume = null }) {
  if (body?.confirm !== true || typeof body.expectedKey !== 'string' || !SHA256.test(body.expectedKey)) {
    throw error('CORE_LIBRARY_CONFIRM_REQUIRED', '请核对具体构建及官方校验值。', 400);
  }
  assertCoreLibraryIdle(services.operations);
  return runOperation({ services, kind: CORE_LIBRARY_OPERATION, run: async ({ signal, progress, beginCommit, operationId }) => {
    try {
      progress({ phase: 'resolve', done: 0, total: 0 });
      const plan = resume?.plan ?? await coreLibraryPlan(body, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      if (plan.key !== body.expectedKey) throw error('CORE_LIBRARY_PLAN_CHANGED', '官方构建信息已变化，请重新核对。', 412);
      resume?.slot.checkResume();
      progress({ phase: 'download', done: 0, total: plan.artifact.size ?? 0 });
      let reported = 0;
      let lastReport = 0;
      const record = await saveCoreLibraryDownload(plan, {
        cacheRoot: join(dataDir, 'cache', 'artifacts'), downloadsRoot: join(dataDir, 'cache', 'downloads'),
        signal, beginCommit, resumeSlot: resume?.slot,
        onProgress: (bytes, total, attempt) => {
          if (bytes - reported >= 1024 * 1024 || bytes === total || bytes < reported || Date.now() - lastReport >= 2000) {
            lastReport = Date.now();
            progress({ phase: 'download', done: bytes, bytes, total: total ?? plan.artifact.size ?? 0, attempt });
            reported = bytes;
          }
        },
      });
      if (services.instances?.db && officialPlans.has(plan) && ['mojang', 'paper', 'folia'].includes(plan.source)) {
        const { certifyLibraryEntry } = await import('./core-library-proof.mjs');
        await certifyLibraryEntry(services.instances.db, dataDir, operationId, plan, officialPlans.get(plan), record, signal);
      }
      services.audit?.append({ actor, action: 'core.library.download', detail: record });
      return { sha256: record.sha256 };
    } catch (cause) {
      if (signal.aborted || cause instanceof ApiError) throw cause;
      if (['HASH_MISMATCH', 'SIZE_MISMATCH'].includes(cause.code)) {
        throw error('CORE_LIBRARY_CHECKSUM_FAILED', '下载文件未通过官方大小或校验值检查。', 502);
      }
      throw error('CORE_LIBRARY_DOWNLOAD_FAILED', '无法写入可信核心缓存，请检查连接和磁盘空间后重试。', 502);
    }
  } });
}
