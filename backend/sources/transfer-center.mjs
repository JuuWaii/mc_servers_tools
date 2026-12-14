import { ERRORS } from '../core/errors.js';
import { Bandwidth, validLimit } from './bandwidth.mjs';
import { TransferRate } from './transfer-rate.mjs';
import { TransferStore } from './transfer-store.mjs';
import { isTransferKind } from './transfer-checkpoint.mjs';
import { throwIfSourceAborted } from './http.mjs';

const tasks = new WeakMap();
const terminal = new Set(['failed', 'cancelled', 'succeeded']);
const preferences = 'preferences.json';
export const transferFor = signal => tasks.get(signal);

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
  #pack = null;
  #packFileActive = false;
  #packMeter = null;
  #packWritten = 0;
  #lastSampleAttempt = 1;
  #pausedBytes = 0;

  constructor(center, op) {
    this.center = center;
    this.op = op;
    this.signal = op.controller.signal;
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

  resetTiming() {
    this.meter.reset();
    this.#packMeter?.reset();
    this.#packWritten = 0;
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
      if (this.#packFileActive && !rewind && !this.pause) {
        this.#packWritten += bytes - Math.max(this.bytes, this.resumedBytes);
        this.#packMeter.write(this.#packWritten);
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
    if (files.length < 2) return;
    let totalBytes = 0;
    for (const { size } of files) {
      if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(totalBytes + size)) {
        totalBytes = null;
        break;
      }
      totalBytes += size;
    }
    this.#packMeter = new TransferRate();
    this.#packWritten = 0;
    this.#pack = { completed: 0, total: files.length, verifiedBytes: 0, totalBytes };
  }

  verifyPackFile(size, reused = false) {
    // Preserve the single-file response for ordinary downloads. A one-file
    // cache hit also needs to explain why no network traffic was measured.
    if (reused && !this.#pack && this.op.kind === 'import.commit') {
      this.#pack = { completed: 0, total: 1, verifiedBytes: 0, totalBytes: size };
      this.#packFileActive = true;
    }
    if (!this.#packFileActive) return;
    this.#packFileActive = false;
    this.#pack.completed++;
    this.#pack.verifiedBytes += size;
    if (reused) {
      this.#pack.reusedFiles = (this.#pack.reusedFiles ?? 0) + 1;
      this.#pack.reusedBytes = (this.#pack.reusedBytes ?? 0) + size;
    }
  }

  endPack() {
    this.#packFileActive = false;
  }

  view() {
    const { kind, id, instanceId, progress, createdAtMs, updatedAtMs } = this.op;
    const finished = terminal.has(this.op.state);
    const state = finished ? this.op.state : this.pause ? 'paused' : this.cacheIO ? 'verifying' : this.status;
    const timing = state === 'downloading' ? this.meter.read(this.total - this.bytes)
      : { speed: 0, eta: null, meter: null };
    const cancellable = !finished && !this.signal.aborted && this.op.cancellable && !this.op.committing;
    const pausable = cancellable && (this.cacheIO === true || ['downloading', 'retrying', 'waiting', 'queued', 'paused'].includes(state));
    const files = kind === 'import.commit' && progress.phase === 'download' && Number.isSafeInteger(progress.total)
      ? { completed: progress.done, total: progress.total } : null;
    const phase = /^[a-z0-9._-]{1,64}$/i.test(progress.phase) ? progress.phase : null;
    const errorCode = /^[A-Z0-9_]{1,64}$/.test(this.op.error?.code) ? this.op.error.code : null;
    // bytes is an absolute file offset including resumed data. It can shrink
    // on retry and remains populated after verification for legacy clients.
    const displayedBytes = state === 'paused' ? this.#pausedBytes : this.bytes;
    const current = this.#packFileActive && !finished && !this.signal.aborted && Number.isSafeInteger(displayedBytes)
      ? displayedBytes : 0;
    const packRate = this.#packFileActive && state === 'downloading' && !this.signal.aborted
      ? this.#packMeter.read(this.#pack.totalBytes === null ? null : this.#pack.totalBytes - this.#pack.verifiedBytes - current)
      : null;
    return { kind, id, instanceId, createdAtMs, updatedAtMs, state, phase, errorCode, label: this.packLabel ?? this.label ?? null,
      bytes: displayedBytes, total: this.total, attempt: this.attempt, files, ...timing,
      ...(packRate ? { packRate } : {}),
      ...(this.#pack ? { pack: { ...this.#pack, receivedBytes: this.#pack.verifiedBytes + current } } : {}),
      connections: state === 'downloading' ? this.connections : 0,
      resumedBytes: this.resumedBytes, fallback: this.fallback,
      cancellable, pausable, resumable: Boolean(this.reservation) && this.fallback !== 'range' };
  }

  control(action, batchSession = null) {
    if (!this.view().pausable || (action === 'resume') !== this.pause) {
      throw ERRORS.CONFLICT('下载阶段已变化，请刷新后查看。');
    }
    this.pause = action === 'pause';
    this.batchSession = this.pause ? batchSession : null;
    if (this.pause) {
      this.#pausedBytes = this.bytes;
      this.resetTiming();
      this.round?.abort();
    } else {
      if (this.status !== 'waiting') this.status = 'queued';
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

  async run(size, key, transfer, claimed = null) {
    this.hasFile = true;
    this.total = size ?? null;
    this.bytes = this.resumedBytes = 0;
    this.#packFileActive = this.#pack !== null && this.#pack.completed < this.#pack.total;
    this.fallback = null;
    this.attempt = this.#lastSampleAttempt = 1;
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
        const local = AbortSignal.any([signal, this.round.signal]);
        let acquired = false;
        try {
          await center.acquire(local);
          acquired = true;
          local.throwIfAborted();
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
          if (acquired) center.release();
          this.round = null;
        }
      }
    } finally {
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
  #saving = false;
  #gameActive = false;
  #limitKiBps = 0;
  #gameLimitKiBps = 0;
  bandwidth = new Bandwidth();
  parallelism = 2;
  closing = false;

  constructor(dataDir) { this.store = new TransferStore(dataDir); }

  async initialize() {
    const saved = await this.store.read(preferences);
    if ([1, 2, 4].includes(saved?.parallelism)) this.parallelism = saved.parallelism;
    if (validLimit(saved?.limitKiBps)) this.#limitKiBps = saved.limitKiBps;
    if (validLimit(saved?.gameLimitKiBps)) this.#gameLimitKiBps = saved.gameLimitKiBps;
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

  get limitReason() {
    if (!this.#gameLimitKiBps) return 'disabled';
    if (!this.#gameActive) return 'idle';
    return this.#limitKiBps && this.#limitKiBps <= this.#gameLimitKiBps ? 'normal' : 'game';
  }

  preferences(includeGame) {
    const base = { parallelism: this.parallelism, limitKiBps: this.limitKiBps };
    if (!includeGame) return base;
    return { ...base, gameLimitKiBps: this.#gameLimitKiBps,
      effectiveLimitKiBps: this.bandwidth.limitKiBps, limitReason: this.limitReason };
  }

  setGameActive(active) {
    this.#gameActive = active;
    this.#applyLimit();
  }

  #applyLimit() {
    const effective = this.limitReason === 'game' ? this.#gameLimitKiBps : this.#limitKiBps;
    if (effective === this.bandwidth.limitKiBps) return;
    this.bandwidth.setLimit(effective);
    for (const task of this.#recent.values()) task.resetTiming();
  }

  async configure(input, authorize) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length ||
        Object.keys(input).some(key => !['parallelism', 'limitKiBps', 'gameLimitKiBps'].includes(key)) ||
        (Object.hasOwn(input, 'parallelism') && ![1, 2, 4].includes(input.parallelism)) ||
        (Object.hasOwn(input, 'limitKiBps') && !validLimit(input.limitKiBps)) ||
        (Object.hasOwn(input, 'gameLimitKiBps') && !validLimit(input.gameLimitKiBps))) {
      throw ERRORS.BAD_REQUEST('连接数可选 1、2、4。限速须为 0 至 1048576 的整数，单位 KiB/s。0 表示不启用该上限。');
    }
    if (this.#saving) throw ERRORS.CONFLICT('正在保存下载设置，请稍后重试。');
    const next = { parallelism: input.parallelism ?? this.parallelism, limitKiBps: input.limitKiBps ?? this.limitKiBps };
    const gameLimit = input.gameLimitKiBps ?? this.#gameLimitKiBps;
    if (gameLimit) next.gameLimitKiBps = gameLimit;
    if (this.packCache?.enabled) next.packReuse = true;
    this.#saving = true;
    try {
      await this.store.write(preferences, next, authorize);
      this.parallelism = next.parallelism;
      this.#limitKiBps = next.limitKiBps;
      this.#gameLimitKiBps = gameLimit;
      // A game may have started or exited during fsync. Apply the latest
      // activity to the committed settings, without touching paused jobs.
      this.#applyLimit();
      this.available = true;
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

  register(op) {
    if (!isTransferKind(op.kind)) return;
    const task = new Task(this, op);
    tasks.set(task.signal, task);
    this.#recent.set(op.id, task);
  }

  finish(op) {
    if (!this.#recent.has(op.id)) return;
    tasks.delete(op.controller.signal);
    const task = this.#recent.get(op.id);
    this.bandwidth.release(task);
    task.batchSession = null;
    let count = 0;
    for (const [id, task] of [...this.#recent].reverse()) {
      if (terminal.has(task.op.state) && ++count > 50) this.#recent.delete(id);
    }
  }

  list(sessionId) {
    // Hide local inputs unless they actually need a remote file. Online
    // operations can also be paused before getting their first source slot.
    return [...this.#recent.values()].reverse().filter(task => task.hasFile ||
      (!task.op.kind.startsWith('components.') && task.op.kind !== 'import.commit')).map(task => ({
        ...task.view(), batchPaused: Boolean(sessionId && task.pause && task.batchSession === sessionId),
      }));
  }

  control(id, action) {
    const task = this.#recent.get(id);
    if (!task) throw ERRORS.OPERATION_NOT_FOUND();
    task.control(action);
    return task.view();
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
    else await waitForTurn(this.#waiting, signal);
  }

  release() {
    const next = this.#waiting.values().next().value;
    if (next) {
      this.#waiting.delete(next);
      next();
    } else this.#active--;
  }
}
