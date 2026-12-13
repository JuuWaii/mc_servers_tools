import { transferFor } from './transfer-center.mjs';
import { downloadRanges, rangeKey } from './range-transfer.mjs';
import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_MAX_BYTES, downloadVerified, SourcePolicyError, throwIfSourceAborted } from './http.mjs';

const MAX_ATTEMPTS = 24;
const MAX_STALLED_ATTEMPTS = 3;
const MIN_ADVANCE = 1024 * 1024;

// Only a new, reusable prefix earns another block of retries. A server that
// ignores Range and repeatedly sends the same bytes cannot reset this budget.
export class DownloadBudget {
  attempt = 1;
  #creditedBytes;
  #stalled = 0;

  constructor(prefixBytes = 0) { this.#creditedBytes = prefixBytes; }

  nextDelay(prefixBytes, delayMs = 250) {
    if (this.attempt >= MAX_ATTEMPTS) return null;
    if (prefixBytes >= this.#creditedBytes + MIN_ADVANCE) {
      this.#creditedBytes = prefixBytes;
      this.#stalled = 0;
    } else if (++this.#stalled >= MAX_STALLED_ATTEMPTS) {
      return null;
    }
    this.attempt++;
    return delayMs * Math.max(1, this.#stalled);
  }
}

const TRANSIENT = new Set(['NETWORK_ERROR', 'DNS_FAILED', 'ECONNRESET', 'EPIPE', 'ENETUNREACH',
  'EHOSTUNREACH', 'ECONNREFUSED', 'ERR_STREAM_PREMATURE_CLOSE', 'EAI_AGAIN', 'ETIMEDOUT', 'TIMEOUT']);

export function isTransientDownload(error) {
  const status = error.detail?.status;
  return TRANSIENT.has(error.code) || (error.code === 'HTTP_ERROR' && (status === 408 || status === 429 || (Number.isInteger(status) && status >= 500 && status < 600)));
}

// Retry just one GET. Ownership, locking, publication and cache writes stay with
// the caller. Never resume from a path or byte count supplied by an exception.
export async function downloadWithRetries(url, options) {
  const task = transferFor(options.signal);
  if (!task) return singleStream(url, options);
  const key = options.adaptive && options.retries === undefined &&
    (!options.downloadImpl || options.downloadImpl === downloadVerified)
    ? rangeKey(url, options, [task.op.kind, task.op.instanceId]) : null;
  try {
    task.label = options.displayName && /^[a-z0-9_+ .()\[\]-]{1,128}$/i.test(options.displayName)
      ? options.displayName : null;
    return await task.run(options.size, key, (signal, active) => {
      // Derive UI speed from actual writes, but bound progress events and
      // SQLite updates even when a fast peer emits thousands of tiny chunks.
      let last = -1;
      let attempt;
      let at = 0;
      const onProgress = (bytes, total, count) => {
        active.measure(bytes, total, count);
        if (bytes === total || bytes < last || count !== attempt || Date.now() - at >= 400) {
          options.onProgress?.(bytes, total, count);
          last = bytes;
          attempt = count;
          at = Date.now();
        }
      };
      const request = { ...options, signal, onProgress };
      if (active.reservation) return downloadRanges(url, request, active, DownloadBudget, isTransientDownload);
      return singleStream(url, request, active);
    });
  } catch (error) {
    throwIfSourceAborted(options.signal);
    throw safeFailure(error);
  }
}

async function singleStream(url, {
  downloadImpl = downloadVerified, retries, retryDelayMs = 250, adaptive = false,
  onProgress, ...options
}, task) {
  const { dest, signal, size, hashes, maxBytes = DEFAULT_MAX_BYTES } = options;
  if (retries !== undefined && (!Number.isSafeInteger(retries) || retries < 0)) {
    throw new RangeError('Invalid retry count');
  }
  const pinned = Object.entries({ sha512: 128, sha256: 64, sha1: 40, md5: 32 }).some(([key, length]) =>
    typeof hashes?.[key] === 'string' && hashes[key].length === length && /^[a-f0-9]+$/i.test(hashes[key]));
  const budget = adaptive && pinned && retries === undefined ? new DownloadBudget() : null;
  if (options.timeoutMs === undefined) {
    options.timeoutMs = budget ? 30_000 : 300_000;
    if (budget) options.idleTimeoutMs ??= 60_000;
  }
  const partialPath = join(dirname(dest), '.partial-' + randomUUID());
  let resumeFrom = null;
  try {
    for (let attempt = 1; ; attempt++) {
      throwIfSourceAborted(signal);
      if (task) task.status = 'downloading';
      if (attempt > 1) onProgress?.(resumeFrom?.bytes ?? 0, size, attempt);
      try {
        const result = await downloadImpl(url, {
          ...options, partialPath, keepPartial: pinned, resumeFrom,
          onProgress: onProgress && ((bytes, total) => onProgress(bytes, total, attempt)),
        });
        return { ...result, attempts: attempt };
      } catch (error) {
        throwIfSourceAborted(signal);
        const reset = resumeFrom && (error.code === 'RANGE_INVALID' ||
          (error.code === 'HTTP_ERROR' && error.detail?.status === 416));
        if (!reset && !isTransientDownload(error)) throw error;
        if (!budget && attempt > (retries ?? 2)) throw error;
        const part = await lstat(partialPath).catch(e => {
          if (e.code !== 'ENOENT') throw e;
          return null;
        });
        if (part && (!part.isFile() || part.nlink !== 1)) throw error;
        resumeFrom = pinned && !reset && part?.size > 0 && part.size < Math.min(size ?? maxBytes, maxBytes)
          ? { path: partialPath, bytes: part.size } : null;
        const wait = budget ? budget.nextDelay(resumeFrom?.bytes ?? 0, retryDelayMs) : retryDelayMs;
        if (wait === null || error.detail?.wait > 60_000) throw error;
        if (!resumeFrom && part) await rm(partialPath, { force: true });
        if (task) {
          task.status = 'retrying';
          task.attempt = attempt + 1;
          if ([429, 503].includes(error.detail?.status)) task.fallback = 'limit';
        }
        await delay(Math.max(wait, error.detail?.wait ?? 0), undefined, { signal });
      }
    }
  } catch (error) {
    throwIfSourceAborted(signal);
    throw safeFailure(error);
  } finally {
    await rm(partialPath, { force: true });
  }
}

function safeFailure(error) {
  // Do not persist a signed URL, socket message or temporary path in task
  // errors or import journals. Keep the stable code and numeric HTTP status.
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code ?? '') ? error.code : 'DOWNLOAD_FAILED';
  const status = error.detail?.status;
  const message = code === 'TIMEOUT' ? '下载超时。'
    : code === 'HTTP_ERROR' ? '下载源未能提供文件。'
    : isTransientDownload(error) ? '下载连接中断。'
    : ['HASH_MISMATCH', 'SIZE_MISMATCH'].includes(code) ? '下载文件校验失败。'
    : ['ENOSPC', 'EDQUOT'].includes(code) ? '磁盘空间不足。' : '文件下载失败。';
  return new SourcePolicyError(code, message, Number.isInteger(status) ? { status } : undefined);
}
