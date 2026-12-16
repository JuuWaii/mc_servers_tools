import { createHash, randomInt } from 'node:crypto';
import { constants as C } from 'node:fs';
import { lstat, mkdir, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DEFAULT_MAX_BYTES, fileBody, hashPrefix, headerValue, retryAfter, safeGet, SourcePolicyError, throwIfSourceAborted } from './http.mjs';
import { DownloadBudget, isTransientDownload, backoff, retryWindow } from './download-budget.mjs';
import { checkpointParts, lendTail, MAX_HANDOFFS, SlowTail, spreadResume } from './range-balance.mjs';
import { safePart, transferKey } from './transfer-store.mjs';
import { checkpointBytes, checkpointDescription, checkpointLibrary, MIN_RANGE_BYTES, received, strongTag } from './transfer-checkpoint.mjs';
import { followSegments, forgetSegments } from './range-progress.mjs';
import { reserveRangeSpace } from './range-space.mjs';

const MiB = 1024 ** 2;
const MANUAL_MIN_AGE = 10_000;
const MANUAL_MIN_REMAINING = 2 * MiB;
const failure = (code, detail) => new SourcePolicyError(code, '下载未能完成。', detail);
const diskFull = error => error?.code === 'ENOSPC' || error?.code === 'EDQUOT';
const algorithms = ['sha512', 'sha256', 'sha1', 'md5'];

// Sibling headers may already have arrived when the first failure aborts
// the round. Preserve permanent failures, throttling and the longest wait.
function combineRefusals(first, next) {
  if (!first || !isTransientDownload(next)) return next;
  if (!isTransientDownload(first)) return first;
  const [longer, shorter] = next.detail.wait > first.detail.wait ? [next, first] : [first, next];
  if ([429, 503].includes(longer.detail.status) || ![429, 503].includes(shorter.detail.status)) return longer;
  return failure('HTTP_ERROR', { status: shorter.detail.status, wait: longer.detail.wait });
}

export function rangeKey(url, { size, hashes, maxBytes = DEFAULT_MAX_BYTES }, owner) {
  if (!Number.isSafeInteger(size) || size < MIN_RANGE_BYTES || size > maxBytes) return null;
  const pinned = [['sha512', 128], ['sha256', 64], ['sha1', 40]].some(([name, length]) =>
    typeof hashes?.[name] === 'string' && hashes[name].length === length && /^[0-9a-f]+$/i.test(hashes[name]));
  return pinned ? transferKey(url, size, hashes, owner) : null;
}

function split(size, lanes) {
  // Workers take the next interval when ready. A slow connection can hold
  // one interval, not half a JDK. Small files and serial mode are never split.
  // Give the last wave a full set of workers too. For example, splitting
  // 96 MiB + 1 into seven pieces otherwise halves the two-lane tail rate.
  const width = Math.min(lanes, Math.floor(size / (4 * MiB)));
  const waves = Math.ceil(size / (width * 16 * MiB));
  const count = lanes === 1 ? 1 : Math.min(16, waves * width);
  return Array.from({ length: count }, (_, i) => {
    const start = Math.floor(i * size / count);
    return { start, next: start, end: Math.floor((i + 1) * size / count) };
  });
}

function joinUnread(parts) {
  const joined = [];
  for (const part of parts) {
    const last = joined.at(-1);
    if (last && part.next === part.start) last.end = part.end;
    else joined.push({ ...part });
  }
  return joined;
}

async function writePart(file, part, chunk, offset, length) {
  // A handoff can shorten the ownership boundary after the headers arrive.
  let remaining = Math.min(length, part.end - part.next);
  while (remaining > 0) {
    const { bytesWritten } = await file.write(chunk, offset, remaining, part.next);
    if (!bytesWritten) throw failure('PARTIAL_INVALID');
    part.next += bytesWritten;
    offset += bytesWritten;
    remaining -= bytesWritten;
  }
}

// Between writes, next + buffered is the exclusive end of the validated
// body chunk already pulled by fileBody. A loan may precede that pull or
// happen during a quota wait. Smaller grants of the same chunk don't move
// its end; only a further cut can increase this response's overlap.
function accountHandoff(lease, onHandoffOverlap) {
  const overlap = lease.part.next + lease.buffered - lease.part.end;
  const previous = lease.overlap ?? 0;
  if (overlap > previous) {
    lease.overlap = overlap;
    onHandoffOverlap?.(overlap - previous);
  }
}

async function consume(stream, file, part, signal, idleMs, report, lease, { take, onReceived, onHandoffOverlap, onBody }, earlyResume) {
  const wireEnd = part.end;
  const interrupt = () => stream.destroy?.();
  const beforeWrite = (bytes, active) => {
    lease.buffered = bytes;
    // A helper already owns everything beyond the new cut. Once the
    // donor's last required chunk is in hand, stop the peer before any
    // quota or disk wait. The entire pulled chunk still counts as traffic.
    if (part.end < wireEnd && bytes >= part.end - part.next) {
      accountHandoff(lease, onHandoffOverlap);
      if (!stream.destroyed) interrupt();
    }
    if (lease.observing) lease.busySince = performance.now();
    const grant = take ? take(bytes, active) : bytes;
    // fileBody has checked the response bounds. It may call take repeatedly
    // for one read: disqualify the whole idle window on any wait or split.
    // A read in progress is never used until its write has drained.
    const sample = lease.sample;
    if (sample && lease.validator && lease.observing) {
      if (grant !== bytes || (sample.block ?? bytes) !== bytes) sample.block = 0;
      else if (part.next !== lease.from) { // headers can shorten the first read
        sample.block = bytes;
        sample.blocks = (sample.blocks ?? 0) + 1;
        sample.lastRead = lease.busySince;
      }
    }
    return grant;
  };
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    throwIfSourceAborted(signal);
    for await (const chunk of fileBody(stream, { signal, idleTimeoutMs: idleMs, take: beforeWrite,
      size: wireEnd, start: part.next, earlyResume, onReceived, onBody, onUnspent: lease.onUnspent })) {
      throwIfSourceAborted(signal);
      if (lease.retired) return;
      lease.writing = true;
      try {
        await writePart(file, part, chunk, 0, chunk.length);
      } finally { lease.writing = false; }
      lease.buffered -= chunk.length;
      report();
      if (lease.busySince !== undefined) {
        lease.localMs += performance.now() - lease.busySince;
        lease.busySince = undefined;
      }
      if (part.end !== wireEnd && part.next === part.end) return;
    }
    throwIfSourceAborted(signal);
    if (part.next !== part.end) throw failure('ERR_STREAM_PREMATURE_CLOSE');
  } catch (error) {
    throwIfSourceAborted(signal);
    if (!lease.retired || !['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ABORT_ERR'].includes(error.code)) throw error;
  } finally {
    signal.removeEventListener('abort', interrupt);
  }
}

// Each worker has a disjoint interval and writes at explicit offsets. The file
// length alone is never used as a resume cursor: it may contain sparse holes.
export async function downloadRanges(url, options, task) {
  const { signal, size, hashes, dest, mode = 0o644, retryDelayMs = 250, idleTimeoutMs = 60_000, onProgress } = options;
  if (!dest || !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs <= 0 || idleTimeoutMs > 2147483647) {
    throw failure('BAD_ARGUMENT');
  }
  const slot = task.reservation;
  await slot.validate();
  slot.checkResume?.();
  const file = await open(slot.path, C.O_RDWR | (slot.checkResume ? 0 : C.O_CREAT) | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
  let budget;
  let parts;
  let tag = null;
  let receipt;
  let lanes = task.fallback ? 1 : task.center.parallelism;
  let handoffs = MAX_HANDOFFS;
  let lastCheckpoint = Date.now();
  let writing;
  let checkpointError;
  let releaseSpace;
  let durable = 0;
  let retained;
  let publishing = false;
  let failureCause;
  let preserve = false;
  const unspent = [];
  const description = checkpointDescription(task.op.kind, url, options.displayName);
  const library = checkpointLibrary(slot.key, task.op, options.librarySelection);
  if (library) description.library = library;
  const checkpoint = async (confirm = false) => {
    const value = { size, tag, parts: checkpointParts(parts), ...description };
    // A complete cursor is not a resumable checkpoint. After a failed
    // final sync, leave one byte to fetch and recheck the entire digest.
    const bytes = received(value.parts);
    if (bytes === size) value.parts.at(-1).next--;
    await file.datasync();
    // A failed request or immediate pause can checkpoint the same islands
    // after repartitioning. Only new payload should consume an extension.
    if (!retained || bytes !== durable) {
      await slot.checkpoint(value);
      retained = null;
    }
    durable = received(value.parts);
    // Only a drained round can attest to a pause. Periodic snapshots may
    // trail pending writes, and a failed readback must not fail the download.
    if (confirm && bytes > 0 && bytes < size && !task.retryState.rangeRejected) {
      task.retryState.proof = await slot.confirmCheckpoint(retained ?? value, file).catch(() => null);
    }
  };
  const report = () => {
    const bytes = received(parts);
    onProgress(bytes, size, budget.attempt);
    if (checkpointError) throw checkpointError;
    if (bytes > 0 && bytes < size && Date.now() - lastCheckpoint >= 1500 && !writing) {
      lastCheckpoint = Date.now();
      writing = checkpoint().catch(error => { checkpointError = error; }).finally(() => { writing = null; });
    }
  };

  async function resetToSerial() {
    unspent.length = 0;
    // Drain any outstanding snapshot before invalidating its byte ranges.
    await writing;
    durable = 0;
    retained = null;
    parts = split(size, 1);
    lanes = 1;
    tag = null;
    task.fallback = 'range';
    // A later throttle can replace the visible fallback reason. Keep the
    // original Range rejection for the lifetime of this file only.
    task.retryState.rangeRejected = true;
    task.resumedBytes = 0;
    await file.truncate(0);
    if (checkpointError) throw checkpointError;
  }

  // Reuse only within the same open file and short retry. Drain before
  // re-splitting or joining parts. The normal bandwidth grants and writes
  // advance progress; the receipt already counted these bytes on arrival.
  async function flushUnspent() {
    for (const { part, next, bytes } of unspent) {
      if (!parts.includes(part) || part.next !== next) continue;
      let offset = 0;
      while (offset < bytes.length) {
        let count;
        try { count = await options.take(bytes.length - offset, signal); }
        catch (error) { throwIfSourceAborted(signal); throw error; }
        throwIfSourceAborted(signal);
        const before = part.next;
        try { await writePart(file, part, bytes, offset, count); }
        finally { options.onRetryWrite?.(part.next - before); }
        offset += count;
        report();
      }
    }
    unspent.length = 0;
  }

  async function finish(error) {
    // A selected library checkpoint still belongs to its original owner
    // until admission. A failed initial read has no new state to commit.
    if (slot.checkResume || (diskFull(error) && !parts)) return;
    const cancelled = task.signal?.aborted && !task.center.closing;
    const interrupted = signal.aborted && ['CANCELED', 'ABORT_ERR'].includes(error?.code);
    const bytes = parts && received(parts);
    if (!error || !bytes || cancelled || !(diskFull(error) || preserve || interrupted)) return slot.clear();

    // chmod may already have run when the final sync or rename failed.
    if (publishing) await file.chmod(0o600);
    const stat = await file.stat();
    const pathInfo = await lstat(slot.path);
    if (!safePart(stat) || !safePart(pathInfo) || stat.ino !== pathInfo.ino || stat.dev !== pathInfo.dev ||
        parts.some(part => part.next > part.start && part.next > stat.size)) return slot.clear();

    // Do not refresh the timestamp/ID merely because admission was refused.
    if (diskFull(error) && bytes === durable) return;
    try {
      await checkpoint(interrupted && task.pause && !checkpointError);
      // An in-flight write can outlive the pause progress callback.
      if (signal.aborted) task.bytes = durable;
    } catch (secondary) {
      // Atomic sidecar replacement leaves the earlier checkpoint usable,
      // except after a full restart which has invalidated all old intervals.
      if (!durable) await slot.clear();
      throw secondary;
    }
  }

  async function fetchPart(part, group, first, onValidatedRange, owners) {
    const headers = { ...options.headers };
    const range = part.next > 0 || part.end !== size;
    const pinned = task.retryState.manual;
    if (pinned && (!range || pinned.validator !== tag)) throw failure('RANGE_INVALID');
    if (range) {
      headers.range = 'bytes=' + part.next + '-' + (part.end - 1);
      if (tag) headers['if-range'] = tag;
    }
    options.onReceived?.(0);
    const since = performance.now();
    const response = await safeGet(url, {
      allowedHosts: options.allowedHosts, resolver: options.resolver, requestImpl: options.requestImpl,
      timeoutMs: options.timeoutMs, userAgent: options.userAgent, signal: group, headers, streamingBody: true,
    });
    const { stream, status } = response;
    const header = name => headerValue(response.headers, name);
    try {
      const current = strongTag(header('etag'));
      // A user requested a new connection, never a new representation.
      // Keep this constraint through retries, pauses and later intervals of
      // this file. A fresh signed redirect may change its query, not origin.
      if (pinned && (status === 200 || status === 206) &&
          (status !== 206 || current !== pinned.validator || header('content-length') == null ||
           new URL(response.finalUrl).origin !== pinned.origin)) throw failure('RANGE_INVALID');
      if (status === 200 && range) {
        if (!first) throw failure('RANGE_INVALID');
        // A full response to the first request is already the serial fallback.
        // No sibling has started. Reuse the body rather than requesting it again.
        await resetToSerial();
        part = parts[0];
        tag = current;
        report();
      } else if (status === 206 && range) {
        const expected = 'bytes ' + part.next + '-' + (part.end - 1) + '/' + size;
        if (header('content-range') !== expected || (tag && current && tag !== current)) throw failure('RANGE_INVALID');
        tag ??= current;
      } else if (status !== 200) {
        if (range && [400, 405, 416, 501].includes(status)) throw failure('RANGE_INVALID');
        throw failure('HTTP_ERROR', { status, wait: retryAfter(response.headers, stream) });
      } else tag = current;
      const declared = header('content-length');
      if (declared != null && String(declared) !== String(part.end - part.next)) throw failure('SIZE_MISMATCH');
      if (header('content-encoding') && header('content-encoding') !== 'identity') throw failure('SIZE_MISMATCH');
      if (first) {
        receipt = { finalUrl: response.finalUrl, chain: response.chain };
        if (status === 206) onValidatedRange();
      }
      const lease = { part, stream, localMs: 0, since, from: part.next,
        origin: status === 206 ? new URL(response.finalUrl).origin : null };
      if (status === 206) {
        owners.add(lease);
        lease.opened = performance.now();
        lease.validatedAt = lease.opened;
        lease.wireEnd = part.end;
        lease.validator = declared != null ? current : null;
        if (current && declared != null) lease.onUnspent = (chunk, offset) => {
          // A sibling failed while this validated response waited for quota.
          // Copy at most one block per lane, never its underlying socket slab
          // or any bytes already owned by a helper. Pauses keep disk state only.
          if (signal.aborted || lease.retired) return;
          const length = Math.min(chunk.length - offset, part.end - part.next, 64 * 1024);
          if (length > 0) unspent.push({ part, next: part.next, bytes: Buffer.from(chunk.subarray(offset, offset + length)) });
        };
      }
      try {
        const earlyResume = budget.attempt === 1 && status === 206
          ? () => !task.center.bandwidth.limitKiBps : undefined;
        await consume(stream, file, part, group, idleTimeoutMs, report, lease, options, earlyResume);
        return lease;
      } finally { owners.delete(lease); }
    } finally {
      stream.destroy?.();
    }
  }

  async function round() {
    // A settings write may have completed while loading a checkpoint or
    // waiting for a retry. A per-file downgrade always wins over preferences.
    lanes = task.fallback ? 1 : task.center.parallelism;
    if (lanes === 1) parts = joinUnread(parts);
    const pending = parts.filter(part => part.next < part.end);
    const cancel = new AbortController();
    const group = AbortSignal.any([signal, cancel.signal]);
    let cause;
    let refusal;
    const workers = [];
    const owners = new Set();
    const assigned = new Set();
    let reconnecting = false;
    // Sample synchronously on list and again on click. There is no timer,
    // queued user intent or callback that could interrupt the next response.
    const rangeOffer = () => {
      if (group.aborted || reconnecting || writing || checkpointError ||
          task.connections !== 1 || owners.size !== 1) return;
      const owner = owners.values().next().value;
      const { stream, part, validator, origin } = owner;
      if (!validator || validator !== tag || owner.retired || owner.writing || owner.buffered ||
          typeof stream.destroy !== 'function' || stream.destroyed || stream.errored ||
          stream.readableEnded || stream.readableLength || stream.complete ||
          performance.now() - owner.validatedAt < MANUAL_MIN_AGE ||
          part.end - part.next < MANUAL_MIN_REMAINING || !received(parts)) return;
      return owner.offer ??= {
        revision: randomInt(1, 2 ** 47),
        restart() {
          task.retryState.manual = { validator, origin };
          task.manualRestarts = 1;
          reconnecting = owner.retired = owner.manual = true;
          stream.destroy();
        },
      };
    };
    const { bandwidth } = task.center;
    let revision = bandwidth.revision;
    let recovery = lanes > 1 && !task.slowRestarts && !bandwidth.limitKiBps
      ? new SlowTail(performance.now(), received(parts), lanes) : null;
    const launchOthers = () => {
      while (task.connections < lanes && pending.length && !group.aborted) workers.push(worker(false));
    };
    let timer;
    const adjustParallelism = () => {
      if (group.aborted || reconnecting || task.fallback || task.center.closing) return;
      if (lanes !== task.center.parallelism) {
        lanes = task.center.parallelism;
        // A different number of lanes invalidates the rate comparison, not
        // the file's handoff/restart allowance or any current writer's lease.
        recovery = null;
        for (const owner of owners) {
          owner.sample = null;
          owner.offer = undefined;
        }
      }
      if (lanes === 1) {
        clearInterval(timer);
        timer = undefined;
        return;
      }
      if (!timer && (handoffs || !task.slowRestarts)) {
        timer = setInterval(() => {
          try { balance(); }
          catch (error) { cause ??= error; cancel.abort(); }
        }, 250);
      }
      launchOthers();
    };
    const onValidatedRange = () => {
      if (group.aborted || task.fallback || task.center.closing) return;
      reconnecting = false;
      task.rangeOffer = rangeOffer;
      // Changes during the probe are applied here, never before checking
      // the exact 206, length, encoding and validator of this response.
      // Even a single resumed hole can later lend work to a helper.
      task.adjustParallelism = adjustParallelism;
      adjustParallelism();
    };
    task.connections = 0;
    const worker = async first => {
      for (const owner of owners) owner.offer = undefined;
      task.connections++;
      try {
        // Retiring workers release their old socket normally. This test,
        // shifting the next interval and dropping the permit are synchronous.
        while (pending.length && task.connections <= lanes && !group.aborted) {
          const part = pending.shift();
          let lease;
          assigned.add(part);
          try {
            lease = await fetchPart(part, group, first, onValidatedRange, owners);
          } finally { assigned.delete(part); }
          recovery?.completed(performance.now(), lease);
          if ((lease.restart || lease.manual) && !group.aborted) {
            // The old response has drained. Reuse its permit and cursor
            // before taking any other pending interval. Only the automatic
            // tail recovery consumes the operation's slow restart allowance.
            if (lease.restart) {
              task.slowRestarts = 1;
              recovery = null;
            }
            task.meter.reset();
            pending.unshift(part);
            first = true;
            continue;
          }
          if (first && lanes === 1 && !parts.includes(part)) pending.length = 0;
          first = false;
        }
      } catch (error) {
        task.adjustParallelism = undefined;
        cause ??= error;
        if (error.code === 'HTTP_ERROR') refusal = combineRefusals(refusal, error);
        cancel.abort();
      } finally { task.connections--; }
    };
    // Sample only after the normal queue drains. Keep donors running while
    // helpers start and never lend from a response whose headers are pending.
    const balance = () => {
      if (group.aborted || reconnecting || lanes === 1 || (!handoffs && task.slowRestarts)) return;
      const now = performance.now();
      if (revision !== bandwidth.revision || task.center.parallelism === 1) {
        revision = bandwidth.revision;
        recovery = null;
        for (const owner of owners) owner.sample = null;
      }
      if (bandwidth.limitKiBps || task.center.parallelism === 1) return;
      const openingPair = lanes === 2 && parts.length === 2 && handoffs === MAX_HANDOFFS && budget.attempt === 1;
      if (!task.slowRestarts) {
        const bytes = received(parts);
        if (!recovery) {
          recovery = new SlowTail(now, bytes, lanes);
          // Existing leases can provide new evidence, never credit bytes
          // transferred under a previous lane count or bandwidth policy.
          for (const owner of owners) {
            owner.opened = owner.since = now;
            owner.from = owner.part.next;
            owner.localMs = 0;
            if (owner.busySince !== undefined) owner.busySince = now;
          }
        }
        if (openingPair) recovery.observePair(now, owners);
        const last = !pending.length && task.connections === 1 && owners.size === 1
          ? owners.values().next().value : null;
        if (last) last.observing = true;
        if (recovery.observe(now, bytes, last, handoffs, owners) && last) {
          last.retired = last.restart = true;
          last.stream.destroy();
          return;
        }
      }
      if (!handoffs) return;
      // Local throttling isn't evidence of a slow peer. Avoid speculative handoffs.
      if (pending.length || task.connections >= lanes) {
        for (const owner of owners) owner.sample = null;
        return;
      }
      const candidates = [...owners].filter(o => !o.retired && o.part.next < o.part.end);
      for (const owner of candidates) {
        const slots = Math.min(lanes - task.connections, handoffs, candidates.length > 1 ? 1 : lanes);
        // A donor's idle window can begin while another peer is still
        // finishing. Measure its local waits from that first sample.
        if (recovery && owner.validator) owner.observing = true;
        const peerRate = task.connections === 1 && recovery ? recovery.helperRate(now, owner) : 0;
        const openingRate = openingPair && recovery ? recovery.openingRate(now, owner) : 0;
        const finalPair = peerRate > 0 && budget.attempt === 1 && handoffs === MAX_HANDOFFS - 2 &&
          recovery.completedPair(owner);
        const helpers = lendTail(parts, owner, slots, now, peerRate, openingRate, finalPair);
        if (!helpers.length) continue;
        if (openingRate) recovery.watchOpeningLoan(now, owner.part, helpers[0]);
        handoffs -= helpers.length;
        pending.push(...helpers);
        options.onReassign?.(helpers.length);
        if (owner.buffered) accountHandoff(owner, options.onHandoffOverlap);
        launchOthers();
      }
    };
    try {
      followSegments(task, parts, assigned);
      // The first response validates Range support before opening siblings.
      // A live iterator also drains workers appended by late handoffs.
      await worker(true);
      for (const work of workers) await work;
    } finally {
      task.adjustParallelism = undefined;
      task.rangeOffer = undefined;
      forgetSegments(task);
      clearInterval(timer);
    }
    if (refusal && (cause.code === 'RANGE_INVALID' || isTransientDownload(cause))) {
      if (cause.code === 'RANGE_INVALID') {
        if (task.retryState.manual) throw cause;
        await resetToSerial();
      }
      throw refusal;
    }
    if (cause) throw cause;
    throwIfSourceAborted(signal);
  }

  try {
    const original = await file.stat();
    if (!safePart(original)) throw failure('PARTIAL_INVALID');
    const saved = await slot.load();
    durable = checkpointBytes(saved, original.size, size);
    if ((slot.checkResume || task.retryState.manual) && !durable) throw failure('PARTIAL_INVALID');
    if (durable) {
      if (saved.retainedFromNs) retained = saved;
      parts = spreadResume(saved.parts, lanes);
      tag = saved.tag;
    } else {
      parts = split(size, lanes);
      await file.truncate(0);
    }
    releaseSpace = await reserveRangeSpace(slot.path, original.dev, () => size - received(parts));
    if (slot.checkResume) {
      slot.checkResume(await file.stat({ bigint: true }));
      // From here the operation owns the file. Later pause cycles read its
      // own new checkpoint, not the version selected in the original list.
      delete slot.checkResume;
    }
    task.resumedBytes = received(parts);
    budget = task.retryState.budget ??= new DownloadBudget(task.resumedBytes);
    for (;;) {
      throwIfSourceAborted(signal);
      task.status = 'downloading';
      report();
      if (unspent.length) await flushUnspent();
      try {
        await round();
        break;
      } catch (error) {
        await writing;
        if (checkpointError && !diskFull(error) && (task.retryState.manual || error.code !== 'RANGE_INVALID')) throw checkpointError;
        // A pause can race draining a sibling or a checkpoint. Preserve
        // the provider's response on the operation before restarting.
        if (error.code !== 'HTTP_ERROR') throwIfSourceAborted(signal);
        // Keep the sparse checkpoint on a refused handover. A bad final
        // digest, in contrast, must still clear all untrusted bytes.
        if (task.retryState.manual && !isTransientDownload(error) &&
            ['RANGE_INVALID', 'SIZE_MISMATCH', 'HTTP_ERROR', 'REDIRECT_BLOCKED', 'PRIVATE_ADDRESS'].includes(error.code)) {
          preserve = true;
          throw error;
        }
        if (error.code === 'RANGE_INVALID') {
          await resetToSerial();
        } else if (!isTransientDownload(error)) throw error;
        const attempt = budget.attempt;
        const wait = backoff(error, budget.nextDelay(received(parts), retryDelayMs), attempt, retryDelayMs);
        if (wait === null) {
          preserve = true;
          throw error;
        }
        if (error.detail?.status === 429 || error.detail?.status === 503 || budget.attempt >= 3) {
          task.fallback = error.detail?.status === 429 || error.detail?.status === 503 ? 'limit' : 'network';
          lanes = 1;
        }
        task.resumedBytes = received(parts);
        task.attempt = budget.attempt;
        task.retryState.window = retryWindow(error, wait);
        if (task.retryState.window.yieldSlot) unspent.length = 0;
        // A long cooldown parks without aborting on pause. Its cursor is
        // valid only while parked, never for a subsequent attempt.
        await checkpoint(task.retryState.window.yieldSlot);
        try { await task.backoff(task.retryState.window, signal); }
        finally { task.retryState.proof = null; }
      }
    }
    await writing;
    if (checkpointError) throw checkpointError;
    task.status = 'verifying';
    const before = await file.stat();
    if (received(parts) !== size || before.size !== size || !safePart(before)) throw failure('SIZE_MISMATCH');
    const digests = algorithms.map(name => createHash(name));
    // A full count still needs the identity, digest and publication checks.
    task.verification = { checkedBytes: 0, totalBytes: size };
    try {
      await hashPrefix(file, before, digests, signal, task.verification);
    } finally {
      task.verification = undefined;
    }
    const observed = Object.fromEntries(algorithms.map((name, i) => [name, digests[i].digest('hex')]));
    for (const name of algorithms) {
      if (hashes[name] && observed[name] !== String(hashes[name]).toLowerCase()) throw failure('HASH_MISMATCH');
    }
    const pathInfo = await lstat(slot.path);
    if (!safePart(pathInfo) || pathInfo.dev !== before.dev || pathInfo.ino !== before.ino ||
        pathInfo.ctimeMs !== before.ctimeMs || pathInfo.mtimeMs !== before.mtimeMs) throw failure('PARTIAL_INVALID');
    await mkdir(dirname(dest), { recursive: true });
    await slot.validate();
    publishing = true;
    await file.chmod(mode);
    await file.sync();
    throwIfSourceAborted(signal);
    await rename(slot.path, dest);
    return { ok: true, url, ...receipt, dest, size, hashes: observed, attempts: budget.attempt,
      resumedFrom: task.resumedBytes, verifiedAt: new Date().toISOString() };
  } catch (error) {
    failureCause = error;
    throw error;
  } finally {
    await writing;
    try {
      await finish(failureCause);
    } catch (error) {
      // A failed rescue (including a second quota error) must not replace
      // the original write or sync error reported to the operation.
      if (!diskFull(failureCause)) throw error;
    } finally {
      releaseSpace?.();
      await file.close().catch(error => { if (!failureCause) throw error; });
    }
  }
}
