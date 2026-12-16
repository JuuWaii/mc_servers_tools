import { lstat, mkdir, mkdtemp, realpath, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { copyFileDurable, fsyncDir } from '../imports/durable.mjs';
import { extractEntryToFile } from '../imports/zip.mjs';
import { pinnedHttpsRequest, SourcePolicyError } from './http.mjs';
import { downloadWithRetries } from './verified-transfer.mjs';
import { LoaderConnections } from './loader-connections.mjs';
import { loaderLibraries } from './loader-library-pins.mjs';
import { transferFor } from './transfer-center.mjs';
import { MIN_RANGE_BYTES } from './transfer-checkpoint.mjs';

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

async function download(entry, dest, { signal, resolver, requestFor }, displayName, onProgress, lane) {
  const { url, size, sha1, sha256 } = entry;
  const send = requestFor(lane?.lane ?? 0);
  const result = await downloadWithRetries(url, {
    dest, size, maxBytes: size, mode: 0o400, hashes: { sha1, sha256 },
    adaptive: true, signal: lane?.local ?? signal, displayName, onProgress, resolver,
    allowedHosts: [new URL(url).hostname],
    requestImpl: async (current, options) => {
      check(current === url, 'REDIRECT_BLOCKED');
      const response = await (lane ? lane.request(send, current, options) : send(current, options));
      if (response.status >= 300 && response.status < 400) {
        response.stream?.destroy();
        check(false, 'REDIRECT_BLOCKED');
      }
      return response;
    },
  }, lane);
  check(result.finalUrl === url && result.size === size && result.hashes.sha1 === sha1 && result.hashes.sha256 === sha256);
}

async function present(dir) {
  try { await lstat(dir); return true; }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

// Publish one fully verified directory at a time. rename cannot replace a
// nonempty winner of a concurrent install. Losing temps stay under this job.
async function cachedLibrary(entry, cache, options, displayName, onProgress, lane) {
  const { job, signal } = options;
  const dir = join(cache, entry.sha256);
  const blob = join(dir, 'blob');
  const reused = await present(dir);
  if (!reused) {
    onProgress(0);
    const temp = await mkdtemp(join(job, 'dependency-'));
    try {
      await download(entry, join(temp, 'blob'), options, displayName, onProgress, lane);
    } catch (error) {
      // A displaced spare discards its private partial. The other stream
      // may be stalled, so don't wait for its next write to fix the total.
      if (lane?.interrupt.signal.aborted && !signal.aborted && !lane.pause) {
        lane.bytes = 0;
        onProgress(0);
      }
      throw error;
    }
    signal?.throwIfAborted();
    await fsyncDir(temp);
    await directory(cache);
    try { await rename(temp, dir); }
    catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
    await fsyncDir(cache);
  }
  if (lane) lane.status = 'verifying';
  await directory(dir);
  const info = await lstat(blob);
  check(info.isFile() && info.nlink === 1 && !(info.mode & 0o7222) && await realpath(blob) === blob);
  check(info.size === entry.size, 'SIZE_MISMATCH');
  return { blob, reused };
}

export async function prepareLoaderLibraries(options, rows) {
  const entries = loaderLibraries(options.spec, rows);
  // Each serial lane rechecks its own DNS pin and TLS peer. Sharing an
  // Agent here could destroy a sibling's live socket on the next lookup.
  const pools = [];
  const requestFor = lane => options.requestImpl ?? ((url, request) =>
    pinnedHttpsRequest(url, { ...request, connectionPool: pools[lane] ??= new LoaderConnections(entries) }));
  try {
    return await stageLibraries({ ...options, requestFor }, entries);
  } finally {
    for (const pool of pools) pool?.close();
  }
}

async function stageLibraries(options, entries) {
  const { managerRoot, work, spec, signal, progress } = options;
  const cache = join(managerRoot, 'cache', 'loader-libraries');
  await directory(dirname(cache), true);
  await directory(cache, true);
  const total = entries.reduce((n, item) => n + item.size, 0);
  const task = transferFor(signal);
  task?.beginLibraries(entries);
  let done = 0;
  let libraryVerified = 0;
  let libraryReused = 0;
  let furthest = 0;
  let last;
  const report = (index, bytes, attempt = 1) => {
    // Count completed private copies exactly once. A retry, 200 restart or
    // displaced spare owns only its current offset, never cumulative traffic.
    const window = task?.window?.snapshot();
    const current = done + (window?.received ?? bytes);
    const libraryIndex = (window?.index ?? index) + 1;
    attempt = window?.attempt ?? attempt;
    // The same byte offset can precede and follow a successful private
    // copy. Only coalesce when the verified count also stayed the same.
    if (last?.done === current && last.libraryIndex === libraryIndex && last.attempt === attempt &&
        last.libraryVerified === libraryVerified) return;
    last = { phase: 'downloading', done: current, bytes: current, total, attempt,
      libraryIndex, libraryCount: entries.length, libraryVerified, libraryReused };
    progress?.(last);
  };
  const visit = async (index, lane) => {
    signal?.throwIfAborted();
    const entry = entries[index];
    furthest = Math.max(furthest, index);
    const label = '[' + (index + 1) + ' of ' + entries.length + '] ' + basename(entry.path);
    let source, reused = false;
    if (entry.bundled) {
      // Both archives have already been verified. Pick the exact member from
      // the static release table, then independently verify the extracted bytes.
      const archive = entry.fromInstaller ? options.installer : join(work, spec.serverJarPath);
      const member = entry.fromInstaller ? 'maven/' + entry.path.slice('libraries/'.length) : 'META-INF/' + entry.path;
      check(archive && await realpath(archive) === archive);
      const temp = await mkdtemp(join(options.job, 'bundled-'));
      const extracted = await extractEntryToFile(archive, member, temp, 'blob', {
        limits: { maxFileUncompressed: entry.size }, signal, mode: 0o400,
      });
      check(extracted.size === entry.size && extracted.sha1 === entry.sha1 && extracted.sha256 === entry.sha256);
      source = extracted.path;
    } else {
      ({ blob: source, reused } = await cachedLibrary(entry, cache, options, label,
        (bytes, _, attempt) => report(index, bytes, attempt), lane));
      if (task?.fallback === 'limit') task.smallFilesLimited = true;
    }
    signal?.throwIfAborted();
    // Validate the destination after the possibly long download or pause.
    let parent = work;
    await directory(parent);
    for (const part of dirname(entry.path).split('/')) {
      parent = join(parent, part);
      await directory(parent, true);
    }
    // A temporary pause can drain a verified copy. Keep the operation signal
    // for this O_EXCL write so resuming never replays it in the same job.
    // The installer may refresh private copies extracted from its archives.
    const copied = await copyFileDurable(source, join(work, entry.path), {
      signal, mode: entry.bundled ? 0o600 : 0o400,
    });
    check(copied.size === entry.size && copied.sha256 === entry.sha256);
    task?.verifyLibrary(entry.size, reused, lane);
    done += entry.size;
    libraryVerified++;
    if (reused) libraryReused++;
    // A single outstanding GET may follow trailing cache hits. Keep its
    // attempt when verification alone changed, including on the final copy.
    report(furthest, 0, !lane && last?.done === done ? last.attempt : 1);
  };
  for (let i = 0; i < entries.length;) {
    let end = i;
    const missing = [];
    if (task?.op.kind === 'core.installer.install' && task.center.parallelism > 1 && !task.smallFilesLimited) {
      // Stage cache hits without a network permit. They must not split one
      // small-file window into serial runs on either side of each hit.
      // Presence is only a hint: visit still rechecks and verifies each copy.
      while (end < entries.length) {
        signal.throwIfAborted();
        const entry = entries[end];
        if (entry.bundled || entry.size >= MIN_RANGE_BYTES) break;
        if (await present(join(cache, entry.sha256))) await visit(end);
        else missing.push(end);
        end++;
      }
    }
    if (end === i) { await visit(i++); continue; }
    if (missing.length >= 2 && task.center.parallelism > 1 && !task.smallFilesLimited) {
      report(missing[0], 0);
      await task.runSmallFiles(entries, i, end, visit, missing);
    } else {
      for (const index of missing) await visit(index);
    }
    i = end;
  }
  return entries;
}
