import { setTimeout as delay } from 'node:timers/promises';
import { TransferRate } from './transfer-rate.mjs';
import { throwIfSourceAborted } from './http.mjs';

// A file borrows its parent's operation, never a second source worker. The
// permit has already been acquired by the window. Only single streams may run.
class PackFile {
  status = 'preparing';
  attempt = 1;
  bytes = 0;
  meter = new TransferRate();
  interrupt = new AbortController();

  constructor(parent, index, lane, total, round) {
    this.parent = parent;
    this.center = parent.center;
    this.op = parent.op;
    this.signal = parent.signal; // cancellation, not a temporary pause during cache IO
    this.local = AbortSignal.any([round, this.interrupt.signal]);
    this.index = index;
    this.lane = lane;
    this.total = total;
  }

  get pause() { return this.parent.pause; }
  get downloading() {
    return this.requesting && this.status === 'downloading' && !this.cacheIO && !this.local.aborted && !this.verified;
  }

  run(size, key, transfer, claimed) {
    if (key || claimed || size !== this.total) throw new Error('Invalid pack transfer');
    this.local.throwIfAborted();
    return transfer(this.local, this);
  }

  async request(send, address, options) {
    this.requesting = true;
    const response = await send(address, options);
    // A 200 instead of 206 restarts the body. Drop the old offset before
    // the first new chunk, even if that chunk is larger than the prefix.
    if (this.bytes && response.status === 200) this.measure(0, this.total, this.attempt);
    return response;
  }

  backoff(wait) {
    this.requesting = false;
    this.retryAt = performance.now() + wait;
  }

  measure(bytes, total, attempt) {
    if (this.local.aborted || this.verified) return;
    if (this.sample !== undefined && (attempt !== this.sample || bytes < this.bytes)) {
      this.meter.reset();
      this.parent.resetPackRate();
    } else if (bytes > this.bytes) {
      this.meter.write(bytes);
      this.parent.addPackBytes(bytes - this.bytes);
    }
    this.sample = this.attempt = attempt;
    this.bytes = bytes;
  }
}

export class PackWindow {
  active = new Set();

  constructor(parent) {
    this.parent = parent;
  }

  primary() {
    let first;
    for (const file of this.active) {
      if (file.downloading) return file;
      if (!file.verified) first ??= file;
    }
    return first;
  }

  yieldSpare() {
    // The first file owns a regular permit. Stop only the later file,
    // never discard a body that has already reached verification.
    const [, spare] = this.active;
    if (spare && spare.status !== 'verifying') spare.interrupt.abort();
  }

  snapshot() {
    const files = [...this.active].filter(file => !file.verified);
    const downloading = files.filter(file => file.downloading);
    const main = this.primary();
    let state = files.length ? 'verifying' : this.parent.status;
    if (downloading.length) state = 'downloading';
    else if (this.cooling || files.some(file => file.status === 'retrying')) state = 'retrying';
    return { state, connections: downloading.length, bytes: main?.bytes ?? 0, total: main?.total ?? null,
      attempt: main?.attempt ?? 1, fallback: main?.fallback ?? null, meter: main?.meter,
      received: files.reduce((n, file) => n + file.bytes, 0) };
  }

  // At most two live promises and a single completion notification. Repeated
  // Promise.race on a stalled peer would retain a handler for every later mod.
  async run(files, start, end, visit) {
    const { parent, active } = this;
    const { center, signal } = parent;
    const retry = [];
    let cursor = start;
    let failure;
    let wake;
    let round;
    let notBefore = 0;
    let deferred;
    const launch = (index, lane) => {
      const file = new PackFile(parent, index, lane, files[index].size, round);
      active.add(file);
      const work = async () => {
        try {
          await visit(index, file);
        } catch (error) {
          const interrupted = file.local.aborted &&
            (error.name === 'AbortError' || ['CANCELED', 'ABORT_ERR', 'NETWORK_ERROR'].includes(error.code));
          if (interrupted) {
            // A pause or handoff must not shorten a server's Retry-After.
            notBefore = Math.max(notBefore, file.retryAt ?? 0);
            if (file.interrupt.signal.aborted) deferred = index;
            retry.push(index);
          } else if (!failure) {
            failure = error;
            parent.round.abort();
          }
        } finally {
          if (file.fallback === 'limit') parent.packLimited = true;
          active.delete(file);
          center.bandwidth.release(file);
          center.release();
          wake?.();
        }
      };
      void work();
    };
    while (active.size || retry.length || cursor < end || parent.pause) {
      if (!active.size) {
        if (failure) throw failure;
        throwIfSourceAborted(signal);
        if (parent.pause) {
          await parent.waitWhilePaused();
          continue;
        }
        if (!retry.length && cursor >= end) break;
        parent.status = 'queued';
        parent.round = new AbortController();
        round = AbortSignal.any([signal, parent.round.signal]);
        try {
          const wait = notBefore - performance.now();
          if (wait > 0) {
            this.cooling = true;
            try { await delay(Math.ceil(wait), undefined, { signal: round }); }
            finally { this.cooling = false; }
          }
          await center.acquire(round);
        } catch (error) {
          throwIfSourceAborted(signal);
          if (round.aborted) continue;
          throw error;
        }
        if (round.aborted) { center.release(); continue; }
        retry.sort((a, b) => a - b);
        launch(retry.shift() ?? cursor++, 0);
      }
      const [first] = active;
      const next = retry[0] ?? cursor;
      // A displaced file only restarts as primary. Different destinations
      // with the same digest wait for their sibling's possible cache fill.
      if (active.size === 1 && !round.aborted && next !== deferred && next < end &&
          !parent.packLimited && !first.fallback && first.status !== 'retrying' &&
          files[first.index].sha512 !== files[next].sha512 && center.borrowFile(() => this.yieldSpare())) {
        launch(retry.shift() ?? cursor++, 1 - first.lane);
      }
      if (active.size) await new Promise(resolve => { wake = resolve; });
    }
    if (failure) throw failure;
    throwIfSourceAborted(signal);
  }
}
