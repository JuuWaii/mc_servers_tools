import { transferFor } from './transfer-center.mjs';
import { ERRORS } from '../core/errors.js';
import { downloadRanges, rangeKey } from './range-transfer.mjs';
import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DEFAULT_MAX_BYTES, downloadVerified, SourcePolicyError, throwIfSourceAborted } from './http.mjs';

import { DownloadBudget, isTransientDownload, backoff, retryWindow, waitForRetry } from './download-budget.mjs';
export { DownloadBudget, isTransientDownload };

// Retry just one GET. Ownership, locking, publication and cache writes stay with
// the caller. Never resume from a path or byte count supplied by an exception.
export async function downloadWithRetries(url, options, packFile = null) {
  const task = packFile ?? transferFor(options.signal);
  if (!task && options.resumeSlot) throw new SourcePolicyError('PARTIAL_INVALID', '原断点已失效。');
  if (!task) return singleStream(url, options);
  const owner = packFile?.parent ?? task;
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
        // A late write may still complete while an aborted round drains.
        // The next round gets its own callback and verified starting offset.
        if (signal.aborted) return;
        active.measure(bytes, total, count);
        if (bytes === total || bytes < last || count !== attempt || Date.now() - at >= 400) {
          options.onProgress?.(bytes, total, count);
          last = bytes;
          attempt = count;
          at = Date.now();
        }
      };
      const request = { ...options, signal, onProgress,
        onBody: active.onBody,
        onReceived: bytes => owner.recordReceived(bytes),
        onRetryWrite: bytes => owner.recordRetryWrite(bytes),
        onReassign: count => owner.recordReassignment(count),
        onHandoffOverlap: bytes => owner.recordHandoffOverlap(bytes),
        take: (bytes, streamSignal) => active.center.bandwidth.take(active, bytes, streamSignal),
        onVerifying: () => { active.status = 'verifying'; },
      };
      if (active.reservation) return downloadRanges(url, request, active);
      return singleStream(url, request, active);
    }, options.resumeSlot);
  } catch (error) {
    throwIfSourceAborted(error.code === 'HTTP_ERROR' ? task.signal : options.signal);
    if (options.resumeSlot?.checkResume && ['CONFLICT', 'PARTIAL_INVALID', 'ENOENT', 'ELOOP'].includes(error.code)) {
      throw ERRORS.CONFLICT('排队期间原断点已失效，请刷新下载中心后重新核对。');
    }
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
  const state = task?.retryState ?? {};
  const budget = adaptive && pinned && retries === undefined ? (state.budget ??= new DownloadBudget()) : null;
  if (options.timeoutMs === undefined) {
    options.timeoutMs = budget ? 30_000 : 300_000;
    if (budget) options.idleTimeoutMs ??= 60_000;
  }
  const partialPath = join(dirname(dest), '.partial-' + randomUUID());
  let resumeFrom = null;
  try {
    for (let attempt = state.attempt ?? 1; ; attempt++) {
      throwIfSourceAborted(signal);
      if (task) task.status = 'downloading';
      if (attempt > 1) onProgress?.(resumeFrom?.bytes ?? 0, size, attempt);
      try {
        const result = await downloadImpl(url, {
          ...options, partialPath, keepPartial: pinned, resumeFrom,
          earlyResume: budget && attempt === 1 && task && (hashes.sha512 || hashes.sha256 || hashes.sha1)
            ? () => !task.center.bandwidth.limitKiBps : undefined,
          onProgress: onProgress && ((bytes, total) => onProgress(bytes, total, attempt)),
        });
        return { ...result, attempts: attempt };
      } catch (error) {
        // A temporary pause must not turn an observed server refusal into
        // a fresh attempt, even when it races the partial-file checks.
        if (error.code !== 'HTTP_ERROR' || !task) throwIfSourceAborted(signal);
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
        const wait = backoff(error, budget ? budget.nextDelay(resumeFrom?.bytes ?? 0, retryDelayMs) : retryDelayMs,
          attempt, retryDelayMs);
        if (wait === null) throw error;
        const retry = retryWindow(error, wait);
        state.window = retry;
        state.attempt = attempt + 1;
        if (!resumeFrom && part) await rm(partialPath, { force: true });
        if (task) {
          task.attempt = state.attempt;
          if ([429, 503].includes(error.detail?.status)) task.fallback = 'limit';
          await task.backoff(retry, signal);
        } else await waitForRetry(retry, signal);
      }
    }
  } catch (error) {
    throwIfSourceAborted(error.code === 'HTTP_ERROR' && task ? task.signal : signal);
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
