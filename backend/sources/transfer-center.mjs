import { ERRORS } from '../core/errors.js';
import { Bandwidth, validLimit } from './bandwidth.mjs';
import { TransferStore } from './transfer-store.mjs';
import { throwIfSourceAborted } from './http.mjs';

const tasks = new WeakMap();
const kinds = new Set(['core.install', 'core.library.download', 'core.installer.install', 'core.installer.download',
  'components.install', 'components.upgrade', 'import.commit', 'runtime.provision', 'runtime.library.install']);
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
  constructor(center, op) {
    this.center = center;
    this.op = op;
    this.signal = op.controller.signal;
    this.status = 'preparing';
    this.bytes = 0;
    this.total = null;
    this.rate = 0;
    this.attempt = 1;
    this.connections = 0;
    this.resumedBytes = 0;
    this.fallback = null;
    this.pause = false;
    this.batchSession = null;
    this.hasFile = false;
    this.waiters = new Set();
  }

  measure(bytes, total, attempt = 1) {
    const now = performance.now();
    if (bytes < this.bytes || !this.sample) {
      this.sample = { now, bytes };
      this.rate = 0;
    }
    const elapsed = now - this.sample.now;
    if (elapsed >= 500) {
      const instant = (bytes - this.sample.bytes) * 1000 / elapsed;
      this.rate = this.rate ? this.rate * 0.65 + instant * 0.35 : instant;
      this.sample = { now, bytes };
    }
    this.bytes = bytes;
    this.total = total ?? null;
    this.attempt = attempt;
    this.updated = now;
  }

  view() {
    const { kind, id, instanceId, progress, createdAtMs, updatedAtMs } = this.op;
    const finished = terminal.has(this.op.state);
    const state = finished ? this.op.state : this.pause ? 'paused' : this.status;
    const speed = state === 'downloading' && performance.now() - this.updated < 3500 ? Math.round(this.rate) : 0;
    const cancellable = !finished && !this.signal.aborted && this.op.cancellable && !this.op.committing;
    const pausable = cancellable && ['downloading', 'retrying', 'waiting', 'queued', 'paused'].includes(state);
    const files = kind === 'import.commit' && progress.phase === 'download' && Number.isSafeInteger(progress.total)
      ? { completed: progress.done, total: progress.total } : null;
    const phase = /^[a-z0-9._-]{1,64}$/i.test(progress.phase) ? progress.phase : null;
    const errorCode = /^[A-Z0-9_]{1,64}$/.test(this.op.error?.code) ? this.op.error.code : null;
    return { kind, id, instanceId, createdAtMs, updatedAtMs, state, phase, errorCode, label: this.label ?? null,
      bytes: this.bytes, total: this.total, attempt: this.attempt, files, speed,
      eta: this.total > this.bytes && speed > 0 ? Math.ceil((this.total - this.bytes) / speed) : null,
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
    if (this.pause) this.round?.abort();
    else {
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

  async run(size, key, transfer) {
    this.hasFile = true;
    this.total = size ?? null;
    this.bytes = this.resumedBytes = 0;
    this.fallback = null;
    this.attempt = 1;
    const { signal, center } = this;
    this.reservation = key && center.available ? await center.store.reserve(key) : null;
    try {
      for (;;) {
        throwIfSourceAborted(signal);
        if (this.pause) {
          await this.waitWhilePaused();
          continue;
        }
        this.status = 'queued';
        this.round = new AbortController();
        const local = AbortSignal.any([signal, this.round.signal]);
        let acquired = false;
        try {
          await center.acquire(local);
          acquired = true;
          local.throwIfAborted();
          this.status = 'downloading';
          this.sample = null;
          this.rate = 0;
          this.connections = 1;
          const result = await transfer(local, this);
          this.bytes = result.size;
          this.total = result.size;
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
          if (signal.aborted && !center.closing) await reservation.clear();
        } finally {
          reservation.release();
          await center.store.sweep().catch(() => {});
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
  bandwidth = new Bandwidth();
  parallelism = 2;
  closing = false;

  constructor(dataDir) { this.store = new TransferStore(dataDir); }

  async initialize() {
    const saved = await this.store.read(preferences);
    if ([1, 2, 4].includes(saved?.parallelism)) this.parallelism = saved.parallelism;
    if (validLimit(saved?.limitKiBps)) this.bandwidth.setLimit(saved.limitKiBps);
    await this.store.sweep();
    this.available = true;
  }

  get limitKiBps() { return this.bandwidth.limitKiBps; }

  async configure(input, authorize) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length ||
        Object.keys(input).some(key => !['parallelism', 'limitKiBps'].includes(key)) ||
        (Object.hasOwn(input, 'parallelism') && ![1, 2, 4].includes(input.parallelism)) ||
        (Object.hasOwn(input, 'limitKiBps') && !validLimit(input.limitKiBps))) {
      throw ERRORS.BAD_REQUEST('连接数可选 1、2、4。总限速须为 0 至 1048576 的整数，单位 KiB/s，0 表示不限速。');
    }
    if (this.#saving) throw ERRORS.CONFLICT('正在保存下载设置，请稍后重试。');
    const next = { parallelism: this.parallelism, limitKiBps: this.limitKiBps, ...input };
    this.#saving = true;
    try {
      await this.store.write(preferences, next, authorize);
      this.parallelism = next.parallelism;
      if (next.limitKiBps !== this.limitKiBps) {
        this.bandwidth.setLimit(next.limitKiBps);
        for (const task of this.#recent.values()) {
          task.sample = null;
          task.rate = 0;
        }
      }
      this.available = true;
    } finally { this.#saving = false; }
  }

  register(op) {
    if (!kinds.has(op.kind)) return;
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
