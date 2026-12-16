import { waitForRetry } from './download-budget.mjs';
import { TransferRate } from './transfer-rate.mjs';
import { throwIfSourceAborted } from './http.mjs';

// Modrinth indexes and pinned loader libraries use different cache keys.
const cacheDigest = file => file.sha512 ?? file.sha256;

// A file borrows its parent's operation, never a second source worker. The
// permit has already been acquired by the window. Only single streams may run.
class PackFile {
  status = 'preparing';
  attempt = 1;
  bytes = 0;
  meter = new TransferRate();
  interrupt = new AbortController();
  held = true;

  constructor(parent, index, lane, total, round, retryState = {}) {
    this.parent = parent;
    this.center = parent.center;
    this.op = parent.op;
    this.signal = parent.signal; // cancellation, not a temporary pause during cache IO
    this.local = AbortSignal.any([round, this.interrupt.signal]);
    this.index = index;
    this.lane = lane;
    this.total = total;
    this.retryState = retryState;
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
    // Prevent a faster sibling refilling this batch while the GET loop
    // records the server's cooldown and saves its own retry state.
    if (response.status === 429 || response.status === 503) this.parent.smallFilesLimited = true;
    // A 200 instead of 206 restarts the body. Drop the old offset before
    // the first new chunk, even if that chunk is larger than the prefix.
    if (this.bytes && response.status === 200) this.measure(0, this.total, this.attempt);
    return response;
  }

  release() {
    if (!this.held) return;
    this.held = false;
    this.center.bandwidth.release(this);
    this.center.release();
  }

  async backoff(retry, signal) {
    this.requesting = false;
    this.status = 'retrying';
    throwIfSourceAborted(signal);
    if (retry.yieldSlot) {
      // Preserve this exact GET loop (including its private partial and
      // retry budget). The window owns the shared worker and readmission.
      this.pending = Promise.withResolvers();
      this.release();
      this.parent.window.wake?.();
      try { await this.pending.promise; }
      finally { this.pending = null; }
    } else await waitForRetry(retry, signal);
    throwIfSourceAborted(signal);
    this.retryState.window = null;
  }

  measure(bytes, total, attempt) {
    if (this.local.aborted || this.verified) return;
    if (this.sample !== undefined && (attempt !== this.sample || bytes < this.bytes)) {
      this.meter.reset();
      this.parent.resetGroupRate();
    } else if (bytes > this.bytes) {
      this.meter.write(bytes);
      this.parent.addGroupBytes(bytes - this.bytes);
    }
    this.sample = this.attempt = attempt;
    this.bytes = bytes;
  }
}

function modOrder(files, start, end, parent) {
  if (parent.op.kind !== 'import.commit' || parent.center.parallelism !== 4 || end - start <= 4) return null;
  const band = index => Math.floor(files[index].size / (256 * 1024));
  const order = Array.from({ length: end - start - 1 }, (_, i) => i + start + 1);
  order.sort((a, b) => band(b) - band(a));
  return [start, ...order];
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

  yieldSpares() {
    // A cooling GET can still be in active without holding any permit.
    // Protect the oldest holder and let verified bodies drain normally.
    let primary = true;
    for (const file of this.active) {
      if (!file.held) continue;
      if (primary) primary = false;
      else if (file.status !== 'verifying') file.interrupt.abort();
    }
  }

  snapshot({ includeFiles = false } = {}) {
    const files = [...this.active].filter(file => !file.verified);
    const downloading = files.filter(file => file.downloading);
    const main = this.primary();
    let state = files.length ? 'verifying' : this.parent.status;
    if (downloading.length) state = 'downloading';
    else if (files.every(file => file.pending)) state = this.parent.status;
    else if (files.some(file => file.status === 'retrying')) state = 'retrying';
    return { state, connections: downloading.length, bytes: main?.bytes ?? 0, total: main?.total ?? null,
      index: main?.index, label: main?.label ?? null,
      // Keep request URLs, local names and internal file objects out of the
      // progress feed. The public position is one-based within this group.
      ...(includeFiles && downloading.length > 1 && {
        parallelProgress: downloading.map(({ index, total, bytes, attempt }) =>
          ({ index: index + 1, total, bytes, attempt })),
      }),
      retry: files.length === 1 ? main?.retryState.window : undefined,
      attempt: main?.attempt ?? 1, fallback: main?.fallback ?? null, meter: main?.meter,
      received: files.reduce((n, file) => n + file.bytes, 0) };
  }

  // At most four live promises and a single completion notification. Repeated
  // Promise.race on a stalled peer would retain a handler for every later mod.
  async run(files, start, end, visit, indices) {
    const { parent, active } = this;
    const { center, signal } = parent;
    const retry = [];
    const interruptedFiles = new Map();
    // In a four-connection modpack, let the heavier files overlap small
    // ones instead of leaving the last large files for one or two lanes.
    // Keep the very first request and ties stable. Publication and progress
    // always use the original manifest index, including on interruption.
    // Loader batches can omit already verified cache hits. Only the cursor
    // is dense; retries, digest checks and progress keep manifest indices.
    const order = indices ?? modOrder(files, start, end, parent);
    const count = order?.length ?? end - start;
    let cursor = 0;
    const position = i => order ? order[i] : start + i;
    let failure;
    let round;
    let notBefore;
    const deferred = new Set();
    const launch = (index, lane) => {
      const file = new PackFile(parent, index, lane, files[index].size, round, interruptedFiles.get(index));
      interruptedFiles.delete(index);
      deferred.delete(index);
      active.add(file);
      const work = async () => {
        try {
          await visit(index, file);
        } catch (error) {
          const interrupted = file.local.aborted &&
            (error.name === 'AbortError' || ['CANCELED', 'ABORT_ERR', 'NETWORK_ERROR'].includes(error.code));
          if (interrupted) {
            // A pause or handoff must not shorten a server's Retry-After.
            const ticket = file.retryState.window;
            if (ticket && (!notBefore || ticket.until > notBefore.until)) notBefore = ticket;
            interruptedFiles.set(index, file.retryState);
            if (file.interrupt.signal.aborted) deferred.add(index);
            retry.push(index);
          } else if (!failure) {
            failure = error;
            parent.round.abort();
          }
        } finally {
          if (file.fallback === 'limit') parent.smallFilesLimited = true;
          active.delete(file);
          // Queue our continuation before release wakes a speculative peer.
          // Existing FIFO waiters still receive the permit synchronously.
          this.wake?.();
          file.release();
        }
      };
      void work();
    };
    while (active.size || retry.length || cursor < count || parent.pause) {
      if (!active.size) {
        if (failure) throw failure;
        throwIfSourceAborted(signal);
        if (parent.pause) {
          await parent.waitWhilePaused();
          continue;
        }
        if (!retry.length && cursor >= count) break;
        parent.status = 'queued';
        parent.round = new AbortController();
        round = AbortSignal.any([signal, parent.round.signal]);
        try {
          await parent.acquireAfter(notBefore, round);
          notBefore = null;
        } catch (error) {
          throwIfSourceAborted(signal);
          if (round.aborted) continue;
          throw error;
        }
        if (round.aborted) { center.release(); continue; }
        retry.sort((a, b) => a - b);
        launch(retry.shift() ?? position(cursor++), 0);
      }
      const peers = [...active];
      if (peers.length && peers.every(file => file.pending)) {
        // No socket or verifier still needs the worker. Respect the latest
        // deadline across siblings, then restart only one at a time. If an
        // unrelated lane failed or was paused, drain every suspended visit.
        const [first] = peers;
        let last = notBefore;
        for (const file of peers) {
          const ticket = file.retryState.window;
          if (!last || ticket.until > last.until) last = ticket;
        }
        try {
          await parent.acquireAfter(last, round);
          first.held = true;
          first.pending.resolve();
        } catch (error) {
          for (const file of active) file.pending.reject(error);
        }
      }
      // Fill only free lanes. Preserve the chosen order and every live TLS
      // pool's ownership, even when a middle file finishes first. A displaced
      // file can only restart as primary; matching hashes wait for cache fill.
      while (active.size && active.size < center.parallelism && !round.aborted && !parent.smallFilesLimited) {
        if (!retry.length && cursor >= count) break;
        const next = retry[0] ?? position(cursor);
        if (deferred.has(next)) break;
        const live = [...active];
        if (live.some(file => !file.held || file.fallback || file.status === 'retrying' ||
            cacheDigest(files[file.index]) === cacheDigest(files[next]))) break;
        if (!center.borrowFile(this)) break;
        let lane = 0;
        while (live.some(file => file.lane === lane)) lane++;
        launch(retry.shift() ?? position(cursor++), lane);
      }
      if (active.size) await new Promise(resolve => { this.wake = resolve; });
    }
    if (failure) throw failure;
    throwIfSourceAborted(signal);
  }
}
