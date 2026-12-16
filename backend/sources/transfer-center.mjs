import { ERRORS } from '../core/errors.js';
import { Bandwidth, validLimit } from './bandwidth.mjs';
import { retryRemaining, waitForRetry } from './download-budget.mjs';
import { segmentSnapshot } from './range-progress.mjs';
import { TransferRate } from './transfer-rate.mjs';
import { PackWindow } from './pack-window.mjs';
import { TransferStore } from './transfer-store.mjs';
import { checkpointLibrary, isReconnectKind, isTransferKind } from './transfer-checkpoint.mjs';
import { throwIfSourceAborted } from './http.mjs';

const tasks = new WeakMap();
const terminal = new Set(['failed', 'cancelled', 'succeeded']);
const preferences = 'preferences.json';
export const transferFor = signal => tasks.get(signal);

function pauseReceipt({ saving, proof }) {
  if (saving) return { state: 'saving' };
  return proof && Date.now() < proof.expiresAtMs
    ? { state: 'saved', bytes: proof.bytes } : { state: 'unavailable' };
}

const clockTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const localMinute = date => date.getHours() * 60 + date.getMinutes();
const pad = n => String(n).padStart(2, '0');
const formatMinute = minute => pad(Math.floor(minute / 60)) + ':' + pad(minute % 60);

function readDailyLimit(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3 ||
      !['start', 'end', 'limitKiBps'].every(key => Object.hasOwn(value, key)) ||
      !clockTime(value.start) || !clockTime(value.end) || value.start === value.end ||
      !validLimit(value.limitKiBps) || !value.limitKiBps) return null;
  return Object.freeze({ start: value.start, end: value.end, limitKiBps: value.limitKiBps });
}

function inWindow({ start, end }, time) {
  return start < end ? start <= time && time < end : time >= start || time < end;
}

function timeZoneName(date) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone) return zone;
  const offset = -date.getTimezoneOffset();
  return 'UTC' + (offset < 0 ? '-' : '+') + formatMinute(Math.abs(offset));
}

function waitForTurn(queue, signal) {
  return new Promise((resolve, reject) => {
    const next = () => {
      signal.removeEventListener('abort', cancel);
      resolve();
    };
    function cancel() {
      queue.delete(next);
      reject(signal.reason);
    }
    queue.add(next);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

class Task {
  #registeredAt = performance.now();
  #finishedAt;
  #receivedBytes;
  #retryWrittenBytes = 0;
  #reassignedSegments = 0;
  #handoffOverlapBytes = 0;
  #library;
  #freeze = () => {
    this.#finishedAt ??= performance.now();
    this.center.bandwidth.withdraw(this);
  };
  #held = false;
  #bodies = 0;
  #bodySignal;
  #cooling;
  #group = null;
  #groupFileActive = false;
  #groupMeter = null;
  #groupWritten = 0;
  #lastSampleAttempt = 1;
  #pausedBytes = 0;
  #pausedSegments;
  #pauseCheckpoint;

  constructor(center, op) {
    this.center = center;
    this.op = op;
    this.signal = op.controller.signal;
    // Cancellation becomes terminal immediately. Draining open files can
    // take longer, and a pause aborts only the separate round signal.
    this.signal.addEventListener('abort', this.#freeze, { once: true });
    this.status = 'preparing';
    this.bytes = 0;
    this.total = null;
    this.meter = new TransferRate();
    this.attempt = 1;
    this.connections = 0;
    this.resumedBytes = 0;
    this.fallback = null;
    this.pause = false;
    this.batchSession = null;
    this.hasFile = false;
    this.waiters = new Set();
  }

  // Lifetime counters belong to the operation, not to a file, retry or lane.
  // Leave traffic absent until a measured GET or a verified local hit. Neither
  // a completed size nor a progress callback proves how much was downloaded.
  recordReceived(bytes) {
    if (this.#finishedAt === undefined) this.#receivedBytes = (this.#receivedBytes ?? 0) + bytes;
  }

  // Count newly assigned subranges, never bytes, sockets or completed
  // transfers. Like retry statistics this belongs only to the live operation.
  recordReassignment(count) {
    if (this.#finishedAt === undefined && count > 0) this.#reassignedSegments += count;
  }

  // Already included in receivedBytes. Never infer this from a file's size
  // or from the bytes replayed on a retry.
  recordHandoffOverlap(bytes) {
    if (this.#finishedAt === undefined && bytes > 0) this.#handoffOverlapBytes += bytes;
  }

  // A subset of receivedBytes that survived an interrupted bandwidth wait
  // and was written on a short in-process retry. Keep it out of saved history.
  recordRetryWrite(bytes) {
    if (this.#finishedAt === undefined && bytes > 0) this.#retryWrittenBytes += bytes;
  }

  finish() {
    this.#freeze();
    this.signal.removeEventListener('abort', this.#freeze);
  }

  receipt(now) {
    return {
      elapsedMs: Math.floor((this.#finishedAt ?? now) - this.#registeredAt),
      ...(this.#receivedBytes !== undefined && { receivedBytes: this.#receivedBytes }),
    };
  }

  // Only a resolved, confirmation-checked global library plan can supply
  // these fields. Bind the normalized selection to this operation, never
  // carry the display name, provider reply or download URL into history.
  noteLibrary(plan) {
    this.#library = checkpointLibrary(this.op.id, this.op, plan);
  }

  takeHistoryReceipt() {
    if (!this.visible || !terminal.has(this.op.state)) return;
    this.#freeze();
    const library = this.#library;
    this.#library = undefined;
    return {
      ...this.receipt(this.#finishedAt),
      ...(!this.#group && this.resumedBytes > 0 && { resumedBytes: this.resumedBytes }),
      library,
    };
  }

  resetTiming() {
    this.meter.reset();
    for (const file of this.window?.active ?? []) file.meter.reset();
    this.resetGroupRate();
  }

  resetGroupRate() {
    this.#groupMeter?.reset();
    this.#groupWritten = 0;
  }

  addGroupBytes(delta) {
    if (!this.#groupMeter) return;
    this.#groupWritten += delta;
    this.#groupMeter.write(this.#groupWritten);
  }

  measure(bytes, total, attempt = 1) {
    // The public attempt can already show the next retry during backoff.
    const rewind = attempt !== this.#lastSampleAttempt || bytes < this.bytes;
    this.#lastSampleAttempt = attempt;
    if (rewind) this.resetTiming();
    if (bytes > this.resumedBytes && bytes !== this.bytes) {
      this.meter.write(bytes);
      // The first callback of a retry announces its starting offset. Across
      // files a reused checkpoint can likewise advance progress without IO.
      if (this.#groupFileActive && !rewind && !this.pause) {
        this.addGroupBytes(bytes - Math.max(this.bytes, this.resumedBytes));
      }
    }
    this.bytes = bytes;
    this.total = total ?? null;
    this.attempt = attempt;
  }

  // Only selected index downloads count. The same operation may already have
  // fetched the outer archive. Retain only counters, never the import plan.
  beginPack(files, label = null) {
    if (this.op.kind !== 'import.commit' || !files.length) return;
    this.packLabel = label;
    if (files.length >= 2) this.#beginGroup(files);
  }

  // Start after the installer and the vanilla server. Neither contributes
  // bytes, elapsed time or a resumed offset to the dependency group.
  beginLibraries(entries) {
    if (this.op.kind !== 'core.installer.install' || !entries.length) return;
    this.label = this.total = this.fallback = null;
    this.bytes = this.resumedBytes = this.connections = 0;
    this.attempt = 1;
    this.#beginGroup(entries);
  }

  #beginGroup(files) {
    let totalBytes = 0;
    for (const { size } of files) {
      if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(totalBytes + size)) {
        totalBytes = null;
        break;
      }
      totalBytes += size;
    }
    this.#groupMeter = new TransferRate();
    this.#groupWritten = 0;
    this.#group = { completed: 0, total: files.length, verifiedBytes: 0, totalBytes };
  }

  async runSmallFiles(files, start, end, visit, indices) {
    this.hasFile = true;
    if (!this.packLabel) this.label = null;
    this.bytes = this.resumedBytes = this.connections = 0;
    this.fallback = null;
    this.attempt = 1;
    this.total = null;
    this.window = new PackWindow(this);
    try {
      await this.window.run(files, start, end, visit, indices);
    } finally {
      this.status = 'processing';
      this.window = this.round = this.pausedWindow = null;
      this.pause = false;
      this.batchSession = null;
    }
  }

  verifyPackFile(size, reused = false, file = null) {
    // Preserve the single-file response for ordinary downloads. A one-file
    // cache hit also needs to explain why no network traffic was measured.
    if (reused && !this.#group && this.op.kind === 'import.commit') {
      this.#group = { completed: 0, total: 1, verifiedBytes: 0, totalBytes: size };
      this.#groupFileActive = true;
    }
    this.#verifyFile(size, reused, file);
  }

  verifyLibrary(size, reused, file) {
    if (this.op.kind !== 'core.installer.install' || !this.#group) return;
    // A bundled or cached dependency never opened a network stream.
    this.#verifyFile(size, reused, file, true);
  }

  #verifyFile(size, reused, file, localAllowed = false) {
    if (file) {
      if (file.verified || !this.window?.active.has(file)) return;
      file.verified = true;
      this.bytes = this.total = size;
      this.attempt = file.attempt;
    } else if (!localAllowed && !this.#groupFileActive) return;
    this.#groupFileActive = false;
    this.#group.completed++;
    this.#group.verifiedBytes += size;
    if (reused) {
      this.recordReceived(0);
      this.#group.reusedFiles = (this.#group.reusedFiles ?? 0) + 1;
      this.#group.reusedBytes = (this.#group.reusedBytes ?? 0) + size;
    }
  }

  endPack() {
    this.#groupFileActive = false;
  }

  get visible() {
    // Hide local inputs unless they actually need a remote file. Online
    // operations can also be paused before getting their first source slot.
    return this.hasFile || (!this.op.kind.startsWith('components.') && this.op.kind !== 'import.commit');
  }

  // Workers can be waiting for headers, opening a checkpoint or draining
  // a failed round. Only a checked response body is a live connection.
  // All streams in a range round share the same cancellation signal.
  onBody = signal => {
    if (!isReconnectKind(this.op.kind)) return;
    this.#bodySignal = signal;
    this.#bodies++;
    this.center.bandwidth.invalidateOffers(this);
    return () => {
      if (!--this.#bodies) this.#bodySignal = undefined;
      this.center.bandwidth.invalidateOffers(this);
    };
  };

  get #activeSingleFile() {
    return this.#held && !this.#group && !this.window && !this.cacheIO && !this.center.closing &&
      !this.pause && !this.signal.aborted && this.#finishedAt === undefined &&
      this.status === 'downloading' && !this.retryState?.window &&
      isReconnectKind(this.op.kind) && this.op.state === 'running' && this.op.cancellable && !this.op.committing;
  }

  get bandwidthEligible() {
    return this.#activeSingleFile && this.connections > 0 && this.#bodySignal && !this.#bodySignal.aborted;
  }

  restartConnection(offer) {
    this.#bodySignal = undefined;
    this.center.bandwidth.withdraw(this);
    offer.restart();
  }

  get reconnectOffer() {
    if (!this.rangeOffer || !this.#activeSingleFile || this.manualRestarts || this.fallback ||
        this.retryState?.rangeRejected) return;
    return this.rangeOffer();
  }

  view(compact = false) {
    const { kind, progress } = this.op;
    const finished = terminal.has(this.op.state);
    const window = this.pausedWindow ?? this.window?.snapshot({ includeFiles: !compact });
    const state = finished ? this.op.state : this.pause ? 'paused' : window?.state ?? (this.cacheIO ? 'verifying' : this.status);
    if (compact && state !== 'downloading') return { state };
    const currentFile = window ?? this;
    const group = this.pausedWindow?.group ?? this.#group;
    const pack = kind === 'import.commit' && group;
    // The operation groups the vanilla input and the dependency set under
    // "downloading". Distinguish them in the center without inventing a pack.
    const libraries = kind === 'core.installer.install' && progress.phase === 'downloading' &&
      Number.isSafeInteger(progress.libraryIndex) && progress.libraryIndex > 0 &&
      Number.isSafeInteger(progress.libraryCount) && progress.libraryIndex <= progress.libraryCount;
    const phase = libraries ? 'loader-libraries' : window && pack ? 'download'
      : /^[a-z0-9._-]{1,64}$/i.test(progress.phase) ? progress.phase : null;
    // bytes is an absolute file offset including resumed data. It can shrink
    // on retry and remains populated after verification for legacy clients.
    const displayedBytes = window?.bytes ?? (state === 'paused' ? this.#pausedBytes : this.bytes);
    const running = !finished && !this.signal.aborted;
    const current = !running ? 0 : window?.received ?? (this.#groupFileActive && Number.isSafeInteger(displayedBytes) ? displayedBytes : 0);
    const groupRate = group && (window || this.#groupFileActive) && state === 'downloading' && running
      ? this.#groupMeter.read(group.totalBytes === null ? null : group.totalBytes - group.verifiedBytes - current)
      : null;
    const timing = compact && groupRate ? groupRate : state === 'downloading'
      ? currentFile.meter.read(currentFile.total - currentFile.bytes) : { speed: 0, eta: null, meter: null };
    if (compact) {
      // No IDs, labels, histories, control state, segment or lane arrays.
      const row = { state, kind, phase, meter: timing.meter, speed: timing.speed };
      if (!running) return row;
      if (group) {
        const { verifiedBytes, totalBytes } = group;
        row[pack ? 'pack' : 'libraries'] = { verifiedBytes, receivedBytes: verifiedBytes + current, totalBytes };
      } else {
        row.bytes = displayedBytes;
        row.total = currentFile.total;
      }
      return row;
    }
    const { id, instanceId, createdAtMs, updatedAtMs } = this.op;
    const cancellable = running && this.op.cancellable && !this.op.committing;
    const pausable = cancellable && (Boolean(this.window) || this.cacheIO === true || ['downloading', 'retrying', 'waiting', 'queued', 'paused'].includes(state));
    let files = null;
    if (window && pack) files = { completed: pack.completed, total: pack.total };
    else if (kind === 'import.commit' && phase === 'download' && Number.isSafeInteger(progress.total)) {
      files = { completed: progress.done, total: progress.total };
    }
    const errorCode = /^[A-Z0-9_]{1,64}$/.test(this.op.error?.code) ? this.op.error.code : null;
    const segments = running && !window && (state === 'paused' ? this.#pausedSegments?.map(segment => ({ ...segment }))
      : state === 'downloading' ? segmentSnapshot(this, displayedBytes) : null);
    // Expose a target only for a validated, live range round. A higher cap
    // does not mean more sockets opened: the last wave may have no work left.
    const liveParallelism = state === 'downloading' && this.adjustParallelism && segments && segments.some(part => part.active)
      ? { target: this.center.parallelism, pending: segments.filter(part => !part.active && part.bytes < part.size).length }
      : null;
    const connections = state === 'downloading' ? window?.connections ?? this.connections : 0;
    const retry = state === 'retrying' && running
      ? this.#cooling ?? (window ? window.retry : this.retryState?.window) : null;
    const retryInMs = retryRemaining(retry);
    const label = this.packLabel ?? window?.label ?? this.label ?? null;
    const offer = this.reconnectOffer;
    return { kind, id, instanceId, createdAtMs, updatedAtMs, state, phase, errorCode, label,
      ...(retryInMs > 0 && { retryInMs, retryReason: retry.reason }),
      bytes: displayedBytes, total: currentFile.total, attempt: currentFile.attempt, files, ...timing,
      ...(running && state === 'verifying' && !window && !group && !this.cacheIO && this.verification &&
        { verification: { ...this.verification } }),
      ...(groupRate && { [pack ? 'packRate' : 'libraryRate']: groupRate }),
      ...(group && { [pack ? 'pack' : 'libraries']: { ...group, receivedBytes: group.verifiedBytes + current,
        ...(window && connections > 1 ? { parallelFiles: connections } : {}) } }),
      connections,
      ...(group && connections > 1 && window?.parallelProgress && { parallelProgress: window.parallelProgress }),
      ...(segments && { segments }),
      ...(liveParallelism && { liveParallelism }),
      ...(running && state === 'paused' && !window && this.#pauseCheckpoint &&
        { pauseCheckpoint: pauseReceipt(this.#pauseCheckpoint) }),
      ...(this.slowRestarts && { slowRestarts: this.slowRestarts }),
      ...(offer && { reconnectRevision: offer.revision }),
      ...(this.manualRestarts && { manualRestarts: this.manualRestarts }),
      ...(this.#reassignedSegments > 0 && { reassignedSegments: this.#reassignedSegments }),
      ...(this.#handoffOverlapBytes > 0 && { handoffOverlapBytes: this.#handoffOverlapBytes }),
      ...(this.#retryWrittenBytes > 0 && { retryWrittenBytes: this.#retryWrittenBytes }),
      resumedBytes: this.resumedBytes, fallback: currentFile.fallback,
      cancellable, pausable, resumable: Boolean(this.reservation) && this.fallback !== 'range' };
  }

  control(action, batchSession = null) {
    if (!this.view().pausable || (action === 'resume') !== this.pause) {
      throw ERRORS.CONFLICT('下载阶段已变化，请刷新后查看。');
    }
    this.pause = action === 'pause';
    this.batchSession = this.pause ? batchSession : null;
    this.#pauseCheckpoint = undefined;
    if (this.pause) {
      this.center.bandwidth.withdraw(this);
      this.#pausedBytes = this.bytes;
      this.#pausedSegments = segmentSnapshot(this, this.bytes, true);
      // Only a live writer can acknowledge this pause. A second click while
      // an earlier round is still draining must not inherit its receipt.
      if (this.reservation && !this.reservation.checkResume && !this.window && !this.cacheIO &&
          this.round && !this.round.signal.aborted && !this.retryState.rangeRejected &&
          (this.status === 'downloading' || this.status === 'retrying')) {
        this.#pauseCheckpoint = this.#cooling ? { proof: this.retryState.proof } : { saving: true };
      }
      if (this.window) this.pausedWindow = { ...this.window.snapshot(), group: this.#group && { ...this.#group } };
      this.resetTiming();
      // While parked for a cooldown there are no live streams. Keep the
      // original retry loop, deadline and verified prefix across a pause.
      if (!this.#cooling) this.round?.abort();
    } else {
      this.pausedWindow = null;
      this.#pausedSegments = undefined;
      if (!this.#cooling && this.status !== 'waiting') this.status = 'queued';
      for (const wake of this.waiters) wake();
      this.waiters.clear();
    }
  }

  async waitWhilePaused() {
    while (this.pause) {
      this.worker?.park();
      await waitForTurn(this.waiters, this.signal);
      await this.worker?.rejoin();
      throwIfSourceAborted(this.signal);
    }
  }

  // Called only when every stream using this worker has drained. Rejoin
  // the ordinary source queue first, then the shared file queue. A parked
  // worker still counts towards the original operation admission bound.
  async acquireAfter(retry, local) {
    throwIfSourceAborted(local);
    if (retryRemaining(retry)) {
      this.status = 'retrying';
      this.#cooling = retry;
      this.worker?.park();
      try {
        await waitForRetry(retry, local);
        while (this.pause) await waitForTurn(this.waiters, local);
      } finally { this.#cooling = null; }
      await this.worker?.rejoin();
      throwIfSourceAborted(local);
    }
    this.status = 'queued';
    await this.center.acquire(local);
    if (local.aborted) {
      this.center.release();
      throwIfSourceAborted(local);
    }
  }

  #releaseFile() {
    if (!this.#held) return;
    this.#held = false;
    this.center.bandwidth.release(this);
    this.center.release();
  }

  async backoff(retry, local) {
    this.status = 'retrying';
    this.center.bandwidth.withdraw(this);
    if (this.#group && this.fallback === 'limit') this.smallFilesLimited = true;
    try {
      if (retry.yieldSlot) {
        this.#releaseFile();
        await this.acquireAfter(retry, local);
        this.#held = true;
      } else await waitForRetry(retry, local);
    } catch (error) {
      // Both queues and the timer use different cancellation errors. Normalize
      // before the range writer decides whether to keep a shutdown checkpoint.
      throwIfSourceAborted(local);
      throw error;
    }
    throwIfSourceAborted(local);
    this.retryState.window = null;
  }

  async run(size, key, transfer, claimed = null) {
    this.hasFile = true;
    this.total = size ?? null;
    this.bytes = this.resumedBytes = 0;
    this.#groupFileActive = this.#group !== null && this.#group.completed < this.#group.total;
    this.fallback = null;
    this.attempt = this.#lastSampleAttempt = 1;
    this.retryState = {};
    const { signal, center } = this;
    if (claimed && (!center.available || !key || key !== claimed.key || !claimed.checkResume)) {
      throw ERRORS.CONFLICT('下载目标与原断点不一致，请重新核对。');
    }
    this.reservation = claimed ?? (key && center.available ? await center.store.reserve(key) : null);
    let completed;
    try {
      for (;;) {
        throwIfSourceAborted(signal);
        if (this.pause) {
          await this.waitWhilePaused();
          continue;
        }
        if (completed) return completed;
        this.status = 'queued';
        this.round = new AbortController();
        this.retryState.proof = null;
        const local = AbortSignal.any([signal, this.round.signal]);
        try {
          await this.acquireAfter(this.retryState.window, local);
          this.#held = true;
          local.throwIfAborted();
          this.retryState.window = null;
          this.status = 'downloading';
          this.meter.reset();
          this.connections = 1;
          const result = await transfer(local, this);
          this.bytes = result.size;
          this.total = result.size;
          // Pausing a best-effort cache write must park the worker, but the
          // network file already passed verification and belongs to staging.
          if (this.pause) {
            completed = result;
            continue;
          }
          return result;
        } catch (error) {
          throwIfSourceAborted(signal);
          if (!this.round.signal.aborted || !['CANCELED', 'ABORT_ERR', 'NETWORK_ERROR'].includes(error.code) && error.name !== 'AbortError') throw error;
        } finally {
          if (this.#pauseCheckpoint?.saving) this.#pauseCheckpoint = { proof: this.retryState.proof };
          this.#releaseFile();
          this.round = null;
        }
      }
    } finally {
      this.retryState = null;
      this.#pausedSegments = undefined;
      this.#pauseCheckpoint = undefined;
      this.status = 'processing';
      this.pause = false;
      this.batchSession = null;
      if (this.reservation) {
        const reservation = this.reservation;
        this.reservation = null;
        try {
          if (signal.aborted && !center.closing && !reservation.checkResume) await reservation.clear();
        } finally {
          reservation.release();
          if (!reservation.checkResume) await center.store.sweep().catch(() => {});
        }
      }
    }
  }
}

export class TransferCenter {
  #recent = new Map();
  #waiting = new Set();
  #active = 0;
  #borrower;
  #pressure;
  #saving = false;
  #gameActive = false;
  #limitKiBps = 0;
  #gameLimitKiBps = 0;
  #dailyLimit = null;
  #lastMinute;
  bandwidth = new Bandwidth();
  parallelism = 2;
  closing = false;

  constructor(dataDir) { this.store = new TransferStore(dataDir); }

  async initialize() {
    const saved = await this.store.read(preferences);
    if ([1, 2, 4].includes(saved?.parallelism)) this.parallelism = saved.parallelism;
    if (validLimit(saved?.limitKiBps)) this.#limitKiBps = saved.limitKiBps;
    if (validLimit(saved?.gameLimitKiBps)) this.#gameLimitKiBps = saved.gameLimitKiBps;
    this.#dailyLimit = readDailyLimit(saved?.dailyLimit);
    this.#applyLimit();
    await this.store.sweep();
    this.available = true;
    if (saved?.packReuse === true) {
      const cache = await this.#cache();
      await cache.restore();
    }
  }

  // The legacy field always means the configured normal rate. Never persist
  // the effective cap or any information about running instances.
  get limitKiBps() { return this.#limitKiBps; }

  get canAdjustParallelism() { return this.available === true && !this.closing; }

  get limitReason() { return this.#applyLimit().limitReason; }

  preferences(includeGame, includeDaily = false) {
    const base = { parallelism: this.parallelism, limitKiBps: this.limitKiBps };
    if (!includeGame) return base;
    const now = includeDaily ? new Date() : null;
    const minute = now ? localMinute(now) : undefined;
    const { effectiveLimitKiBps, limitReason, dailyLimitActive } = this.#applyLimit(minute);
    return { ...base, gameLimitKiBps: this.#gameLimitKiBps, effectiveLimitKiBps, limitReason,
      ...(includeDaily && { dailyLimit: this.#dailyLimit, dailyLimitActive,
        serverTime: formatMinute(minute), serverTimeZone: timeZoneName(now) }) };
  }

  setGameActive(active) {
    this.#gameActive = active;
    this.#applyLimit();
  }

  // Sample civil time at the point of use, even after sleep or a backwards
  // clock adjustment. Only the existing token bucket uses monotonic time.
  #refreshDaily = () => {
    const minute = localMinute(new Date());
    if (minute !== this.#lastMinute) this.#applyLimit(minute);
  };

  #applyLimit(minute = this.#dailyLimit ? localMinute(new Date()) : null) {
    this.#lastMinute = minute;
    const daily = this.#dailyLimit;
    const dailyLimitActive = daily !== null && inWindow(daily, formatMinute(minute));
    let effectiveLimitKiBps = this.#limitKiBps;
    let limitReason = !this.#gameLimitKiBps ? 'disabled' : !this.#gameActive ? 'idle' : 'normal';
    if (this.#gameActive && this.#gameLimitKiBps && (!effectiveLimitKiBps || this.#gameLimitKiBps < effectiveLimitKiBps)) {
      effectiveLimitKiBps = this.#gameLimitKiBps;
      limitReason = 'game';
    }
    // Preserve the existing reason on a tie. Being in the window alone
    // doesn't mean the daily rate is the one constraining traffic.
    if (dailyLimitActive && (!effectiveLimitKiBps || daily.limitKiBps < effectiveLimitKiBps)) {
      effectiveLimitKiBps = daily.limitKiBps;
      limitReason = 'daily';
    }
    if (this.bandwidth.setLimit(effectiveLimitKiBps, daily ? this.#refreshDaily : undefined)) {
      for (const task of this.#recent.values()) task.resetTiming();
    }
    return { effectiveLimitKiBps, limitReason, dailyLimitActive };
  }

  async configure(input, authorize) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length ||
        Object.keys(input).some(key => !['parallelism', 'limitKiBps', 'gameLimitKiBps', 'dailyLimit'].includes(key)) ||
        (Object.hasOwn(input, 'parallelism') && ![1, 2, 4].includes(input.parallelism)) ||
        (Object.hasOwn(input, 'limitKiBps') && !validLimit(input.limitKiBps)) ||
        (Object.hasOwn(input, 'gameLimitKiBps') && !validLimit(input.gameLimitKiBps))) {
      throw ERRORS.BAD_REQUEST('连接数可选 1、2、4。限速须为 0 至 1048576 的整数，单位 KiB/s。0 表示不启用该上限。');
    }
    const changeDaily = Object.hasOwn(input, 'dailyLimit');
    const daily = changeDaily ? readDailyLimit(input.dailyLimit) : this.#dailyLimit;
    if (changeDaily && input.dailyLimit !== null && !daily) {
      throw ERRORS.BAD_REQUEST('每日限速须指定不同的起止时间（24 小时制 HH:mm）和 1 至 1048576 的整数 KiB/s。');
    }
    if (this.#saving) throw ERRORS.CONFLICT('正在保存下载设置，请稍后重试。');
    const next = { parallelism: input.parallelism ?? this.parallelism, limitKiBps: input.limitKiBps ?? this.limitKiBps };
    const gameLimit = input.gameLimitKiBps ?? this.#gameLimitKiBps;
    if (gameLimit) next.gameLimitKiBps = gameLimit;
    if (daily) next.dailyLimit = daily;
    if (this.packCache?.enabled) next.packReuse = true;
    this.#saving = true;
    try {
      await this.store.write(preferences, next, authorize);
      const resize = this.parallelism !== next.parallelism;
      // Invalidate even when a lower game/daily cap masks a settings change.
      if (next.limitKiBps !== this.#limitKiBps || gameLimit !== this.#gameLimitKiBps ||
          daily?.start !== this.#dailyLimit?.start || daily?.end !== this.#dailyLimit?.end ||
          daily?.limitKiBps !== this.#dailyLimit?.limitKiBps) this.bandwidth.invalidateOffers();
      this.parallelism = next.parallelism;
      this.#limitKiBps = next.limitKiBps;
      this.#gameLimitKiBps = gameLimit;
      this.#dailyLimit = daily;
      // The clock and game state may both have changed during fsync.
      // Apply them to the committed settings without waking paused jobs.
      this.#applyLimit();
      this.available = true;
      if (resize && !this.closing) {
        for (const task of this.#recent.values()) task.adjustParallelism?.();
      }
    } finally { this.#saving = false; }
  }

  async #cache() {
    const { PackCache } = await import('./pack-cache.mjs');
    return this.packCache ??= new PackCache(this.store);
  }

  async packCacheStatus(authorize) {
    return (await this.#cache()).status(authorize);
  }

  async configurePackCache(enabled, authorize) {
    if (typeof enabled !== 'boolean') throw ERRORS.BAD_REQUEST('请选择是否保留整合包小文件。');
    if (this.#saving) throw ERRORS.CONFLICT('正在保存下载设置，请稍后重试。');
    this.#saving = true;
    try {
      const cache = await this.#cache();
      const next = this.preferences(false);
      if (this.#gameLimitKiBps) next.gameLimitKiBps = this.#gameLimitKiBps;
      if (this.#dailyLimit) next.dailyLimit = this.#dailyLimit;
      if (enabled) next.packReuse = true;
      return await cache.configure(enabled, authorize, guard => this.store.write(preferences, next, guard));
    } finally { this.#saving = false; }
  }

  async clearPackCache(authorize) {
    return (await this.#cache()).clear(authorize);
  }

  async listPartials() {
    if (!this.available) throw ERRORS.CONFLICT('断点目录不可用，请检查数据目录权限。');
    return this.store.listPartials();
  }

  async removePartial(id, authorize) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw ERRORS.BAD_REQUEST('无效的断点标识。');
    if (!this.available) throw ERRORS.CONFLICT('断点目录不可用，请检查数据目录权限。');
    return this.store.removePartial(id, authorize);
  }

  async extendPartial(id, authorize) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw ERRORS.BAD_REQUEST('无效的断点标识。');
    if (!this.available || this.closing) throw ERRORS.CONFLICT('断点目录不可用，请稍后重试。');
    return this.store.extendPartial(id, authorize);
  }

  register(op) {
    if (!isTransferKind(op.kind)) return;
    const task = new Task(this, op);
    tasks.set(task.signal, task);
    this.#recent.set(op.id, task);
    this.#scheduleSample(150);
  }

  takeHistoryReceipt(op) {
    const task = tasks.get(op.controller.signal);
    if (task?.op === op && task.center === this) return task.takeHistoryReceipt();
  }

  finish(op) {
    if (!this.#recent.has(op.id)) return;
    tasks.delete(op.controller.signal);
    const task = this.#recent.get(op.id);
    task.finish();
    this.bandwidth.release(task);
    task.batchSession = null;
    let count = 0;
    for (const [id, task] of [...this.#recent].reverse()) {
      if (terminal.has(task.op.state) && ++count > 50) this.#recent.delete(id);
    }
  }

  // One clock for all consoles, only while both an observer and a live
  // transfer exist. No measurements on the byte-write path. The server
  // filters these internal IDs per session before aggregating any numbers.
  #observers = new Set();
  #sampleTimer;

  observeDownloads(listener) {
    this.#observers.add(listener);
    this.#sampleDownloads([listener]);
    return () => {
      this.#observers.delete(listener);
      if (!this.#observers.size) {
        clearTimeout(this.#sampleTimer);
        this.#sampleTimer = undefined;
      }
    };
  }

  #scheduleSample(delay) {
    if (!this.#observers.size || this.#sampleTimer) return;
    this.#sampleTimer = setTimeout(() => {
      this.#sampleTimer = undefined;
      this.#sampleDownloads(this.#observers);
    }, delay);
    this.#sampleTimer.unref?.();
  }

  #sampleDownloads(listeners) {
    let live = false;
    let rows = [];
    try {
      for (const task of this.#recent.values()) {
        if (terminal.has(task.op.state)) continue;
        // A component can become visible after local preparation.
        live = true;
        if (!task.visible) continue;
        const { id, instanceId } = task.op;
        rows.push({ id, instanceId, sample: task.view(true) });
      }
    } catch {
      // Never publish a partial total or let a monitor stop a transfer.
      rows = null;
    }
    for (const listener of listeners) {
      try { listener(rows); } catch { /* an observer cannot affect its peers */ }
    }
    if (live) this.#scheduleSample(1000);
  }

  *liveDownloads() {
    for (const task of this.#recent.values()) {
      if (!terminal.has(task.op.state) && task.visible) yield task.view(true);
    }
  }

  list(sessionId) {
    const now = performance.now();
    return [...this.#recent.values()].reverse().filter(task => task.visible).map(task => ({
      ...task.view(), ...task.receipt(now), batchPaused: Boolean(sessionId && task.pause && task.batchSession === sessionId),
    }));
  }

  control(id, action) {
    const task = this.#recent.get(id);
    if (!task) throw ERRORS.OPERATION_NOT_FOUND();
    task.control(action);
    return task.view();
  }

  reconnect(id, revision) {
    const task = this.#recent.get(id);
    if (!task) throw ERRORS.OPERATION_NOT_FOUND();
    const offer = task.reconnectOffer;
    if (!offer || offer.revision !== revision) throw ERRORS.CONFLICT('下载连接已变化或正在处理数据，请刷新后查看。');
    task.restartConnection(offer);
    return task.view();
  }

  bandwidthOffer(id) {
    const task = this.#recent.get(id);
    // Refresh civil time once, before validation. Changing preference and
    // issuing the next revision then use exactly that limit snapshot.
    return task?.bandwidthEligible && this.bandwidth.limitKiBps ? this.bandwidth.offer(task) : null;
  }

  setBandwidthPriority(id, revision, preferred) {
    const offer = this.bandwidthOffer(id);
    if (!offer || offer.revision !== revision || typeof preferred !== 'boolean' || preferred === offer.preferred) {
      throw ERRORS.CONFLICT('下载连接或限速分配已变化，请刷新后查看。');
    }
    const task = this.#recent.get(id);
    this.bandwidth.prefer(preferred ? task : undefined);
    return this.bandwidth.offer(task);
  }

  // Link the caller's freshly ACL-filtered rows to this center's live
  // operations by signal. A file waiting for a connection (#waiting,
  // "queued") is not waiting for a source worker ("waiting").
  waitingTransfers(items) {
    const eligible = new Map();
    for (const item of items) {
      if (item.state !== 'waiting' || !item.pausable) continue;
      const task = this.#recent.get(item.id);
      if (task?.status !== 'waiting' || task.pause || !task.view().pausable) continue;
      eligible.set(task.signal, item);
    }
    return eligible;
  }

  // The caller passes an ACL-filtered snapshot, never client-provided IDs.
  // No await between that snapshot and the last transition.
  controlQueue(items, action, sessionId) {
    let changed = 0;
    // The view is newest first. Wake parked workers in submission order.
    for (const item of items.slice().reverse()) {
      if (!item.pausable) continue;
      const task = this.#recent.get(item.id);
      if (!task?.view().pausable) continue;
      if (action === 'pause' ? task.pause : !task.pause || task.batchSession !== sessionId) continue;
      task.control(action, sessionId);
      changed++;
    }
    return changed;
  }

  async acquire(signal) {
    if (this.#active < 2) this.#active++;
    else {
      if (this.#borrower && !this.#pressure) {
        // Most mods complete within the grace period. Interrupt a stalled
        // speculative body only if another operation is still waiting.
        this.#pressure = setTimeout(() => {
          if (this.#waiting.size) this.#borrower?.yieldSpares();
        }, 750);
      }
      try {
        await waitForTurn(this.#waiting, signal);
      } finally {
        if (!this.#waiting.size) {
          clearTimeout(this.#pressure);
          this.#pressure = null;
          // A cancelled waiter may have suppressed a refill while another
          // lane drained. Reuse the idle lane without waiting for a new body.
          this.#borrower?.wake?.();
        }
      }
    }
  }

  // Only an uncontested small-file window can expand beyond the two regular
  // permits. Two unrelated holders can never borrow on each other's behalf.
  borrowFile(window) {
    if (this.closing || this.#waiting.size || this.#active !== window.active.size ||
        !this.#active || this.#active >= this.parallelism || (this.#active > 1 && this.#borrower !== window)) return false;
    this.#active++;
    this.#borrower = window;
    return true;
  }

  release() {
    // Retire surplus lanes first. Never grant one as an ordinary permit or
    // clear the original waiter's pressure timer while other spares remain.
    if (this.#active > 2) {
      this.#active--;
      return;
    }
    const contested = !this.#borrower;
    clearTimeout(this.#pressure);
    this.#pressure = this.#borrower = null;
    const next = this.#waiting.values().next().value;
    if (next) {
      this.#waiting.delete(next);
      next();
      return;
    }
    this.#active--;
    if (this.#active === 1 && contested && this.parallelism > 1) {
      // Even a two-lane window may be asleep behind one slow response.
      // Wake after FIFO handoff; borrowFile still checks actual availability.
      for (const task of this.#recent.values()) task.window?.wake?.();
    }
  }
}
