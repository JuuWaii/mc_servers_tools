import { lstat, mkdir, mkdtemp, realpath, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { copyFileDurable, fsyncDir } from '../imports/durable.mjs';
import { extractEntryToFile } from '../imports/zip.mjs';
import { pinnedHttpsRequest, SourcePolicyError } from './http.mjs';
import { downloadWithRetries } from './verified-transfer.mjs';
import { LoaderConnections } from './loader-connections.mjs';
import { loaderLibraries } from './loader-library-pins.mjs';

function check(ok, code = 'HASH_MISMATCH') {
  if (!ok) throw new SourcePolicyError(code, '加载器依赖校验失败');
}

async function directory(path, create = false) {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = await lstat(path);
  check(info.isDirectory() && !(info.mode & 0o022) && await realpath(path) === path);
}

async function download(entry, dest, { signal, resolver, requestImpl }, displayName, onProgress) {
  const { url, size, sha1, sha256 } = entry;
  const result = await downloadWithRetries(url, {
    dest, size, maxBytes: size, mode: 0o400, hashes: { sha1, sha256 },
    adaptive: true, signal, displayName, onProgress, resolver,
    allowedHosts: [new URL(url).hostname],
    requestImpl: async (current, options) => {
      check(current === url, 'REDIRECT_BLOCKED');
      const response = await requestImpl(current, options);
      if (response.status >= 300 && response.status < 400) {
        response.stream?.destroy();
        check(false, 'REDIRECT_BLOCKED');
      }
      return response;
    },
  });
  check(result.finalUrl === url && result.size === size && result.hashes.sha1 === sha1 && result.hashes.sha256 === sha256);
}

// Publish one fully verified directory at a time. rename cannot replace a
// nonempty winner of a concurrent install. Losing temps stay under this job.
async function cachedLibrary(entry, cache, options, displayName, onProgress) {
  const { job, signal } = options;
  const dir = join(cache, entry.sha256);
  const blob = join(dir, 'blob');
  const hit = await lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!hit) {
    onProgress(0);
    const temp = await mkdtemp(join(job, 'dependency-'));
    await download(entry, join(temp, 'blob'), options, displayName, onProgress);
    signal?.throwIfAborted();
    await fsyncDir(temp);
    await directory(cache);
    try { await rename(temp, dir); }
    catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
    await fsyncDir(cache);
  }
  await directory(dir);
  const info = await lstat(blob);
  check(info.isFile() && info.nlink === 1 && !(info.mode & 0o7222) && await realpath(blob) === blob);
  check(info.size === entry.size, 'SIZE_MISMATCH');
  return blob;
}

export async function prepareLoaderLibraries(options, rows) {
  const entries = loaderLibraries(options.spec, rows);
  const pool = new LoaderConnections(entries);
  const requestImpl = options.requestImpl ?? ((url, request) =>
    pinnedHttpsRequest(url, { ...request, connectionPool: pool }));
  try {
    return await stageLibraries({ ...options, requestImpl }, entries);
  } finally {
    pool.close();
  }
}

async function stageLibraries(options, entries) {
  const { managerRoot, work, spec, signal, progress } = options;
  const cache = join(managerRoot, 'cache', 'loader-libraries');
  await directory(dirname(cache), true);
  await directory(cache, true);
  const total = entries.reduce((n, item) => n + item.size, 0);
  let done = 0;
  // One registered operation owns one transfer slot at a time. Keep the
  // original signal for scheduling, pause, cancellation and retry accounting.
  for (const [index, entry] of entries.entries()) {
    signal?.throwIfAborted();
    const label = '[' + (index + 1) + ' of ' + entries.length + '] ' + basename(entry.path);
    let reported = -1;
    const report = (bytes, _, attempt = 1) => {
      reported = bytes;
      progress?.({
        phase: 'downloading', done: done + bytes, bytes: done + bytes, total, attempt,
        libraryIndex: index + 1, libraryCount: entries.length,
      });
    };
    let source;
    if (entry.bundled) {
      // Two exact Forge inputs already exist inside the verified Mojang JAR.
      const server = join(work, spec.serverJarPath);
      check(await realpath(server) === server);
      const temp = await mkdtemp(join(options.job, 'bundled-'));
      const extracted = await extractEntryToFile(server, 'META-INF/' + entry.path, temp, 'blob', {
        limits: { maxFileUncompressed: entry.size }, signal, mode: 0o400,
      });
      check(extracted.size === entry.size && extracted.sha1 === entry.sha1 && extracted.sha256 === entry.sha256);
      source = extracted.path;
    } else {
      source = await cachedLibrary(entry, cache, options, label, report);
    }
    signal?.throwIfAborted();
    // Validate the destination after the possibly long download or pause.
    let parent = work;
    await directory(parent);
    for (const part of dirname(entry.path).split('/')) {
      parent = join(parent, part);
      await directory(parent, true);
    }
    // Forge BUNDLER_EXTRACT may refresh the two private Mojang copies.
    const copied = await copyFileDurable(source, join(work, entry.path), {
      signal, mode: entry.bundled ? 0o600 : 0o400,
    });
    check(copied.size === entry.size && copied.sha256 === entry.sha256);
    if (reported !== entry.size) report(entry.size);
    done += entry.size;
  }
  return entries;
}
