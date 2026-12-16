const MiB = 1024 ** 2;
const MIN_RANGE = 4 * MiB;
const MIN_TAIL_SHARE = 2 * MiB;
const WINDOW_MS = 1250;
const MIN_TAIL_MS = 3200;
const STALLED_MS = 2500;
const SLOW_WINDOW_MS = 2500;
const PEER_MEAN_LIMIT = 192 * 1024;
export const MAX_HANDOFFS = 4;
const ordinaryLoan = remaining => Math.max(MIN_TAIL_SHARE, Math.floor(remaining * 0.3));

// Only predict the end of a read on this validated 206, in this idle
// window. The cursor is already a boundary; the file offset need not be
// a multiple of the read size. A different cadence later is always legal.
function measuredBlock(lease, sample, now) {
  const { block, blocks, lastRead, localMs } = sample;
  const elapsed = now - sample.now;
  if (!block || block < 4096 || block > 32 * 1024 || blocks < 8 ||
      !lease.validator || !lease.origin || lease.buffered || lease.busySince !== undefined ||
      localMs == null || lease.localMs - localMs > elapsed / 4 || elapsed > 2 * WINDOW_MS ||
      now - lastRead > WINDOW_MS / 2 || lease.stream.readableLength || lease.stream.destroyed ||
      lease.stream.readableEnded || lease.stream.errored || lease.stream.complete) return 0;
  return block;
}

// Give the donor only bytes it is likely to pull anyway. Skip small wins
// (a late phase shift could cost almost a block), and never round it into
// eligibility for another helper or below the original helper size floor.
function alignKeep(keep, block, ceiling) {
  if (!block) return keep;
  const aligned = Math.ceil(keep / block) * block;
  if (aligned - keep < block / 2 || aligned > ceiling ||
      (aligned >= MIN_RANGE && Math.floor(keep / MIN_TAIL_SHARE) !== Math.floor(aligned / MIN_TAIL_SHARE))) return keep;
  return aligned;
}

// Compare the faster donor estimate, excluding handshake, disk and pacing
// waits. A transient dip or a recent recovery is insufficient.
function donorRates(lease, now, sample) {
  if (sample.localMs == null || lease.busySince !== undefined || lease.stream.readableLength ||
      lease.stream.destroyed || lease.stream.readableEnded) return;
  const window = now - sample.now;
  const local = lease.localMs - sample.localMs;
  const age = now - lease.opened;
  if (window > 2 * WINDOW_MS || age < 2 * WINDOW_MS || local > window / 4 ||
      lease.localMs > age / 4) return;
  const recent = 1000 * (lease.part.next - sample.next) / (window - local);
  const average = 1000 * (lease.part.next - lease.from) / (age - lease.localMs);
  const rate = Math.max(recent, average);
  if (rate > 0) return { rate, recent, steady: rate <= 1.5 * Math.min(recent, average) };
}

// After two successful loans a small remainder can still take seconds.
// Cap this last share at one MiB and one third so even a new socket
// dropping to half the donor's rate can finish alongside it. Leave
// trickles to SlowTail. Require a full window of expected savings.
function finalLoan(lease, now, sample, remaining, peerRate) {
  const rates = donorRates(lease, now, sample);
  if (!rates?.steady || rates.recent <= PEER_MEAN_LIMIT || peerRate < rates.rate * 6 ||
      lease.buffered || lease.stream.complete || lease.stream.errored) return 0;
  const keep = remaining - Math.min(Math.floor(remaining / 3), MiB);
  const aligned = alignKeep(keep, measuredBlock(lease, sample, now), remaining - MiB / 2);
  const loan = remaining - aligned;
  return loan * 1000 >= rates.rate * WINDOW_MS ? loan : 0;
}

// A fast request is not a promise that the next socket will be as fast.
// With only one helper a sudden reversal can leave the new socket
// responsible for most of the file. Lend no more than half of the
// remaining interval, even at a large rate advantage. With more helpers
// the risk is spread out; even then the donor keeps at least 512 KiB
// (8 MiB to lend to three workers, divided into at most 16 shares).
function weightedKeep(lease, now, sample, count, remaining, normal, peerRate, openingRate) {
  const block = measuredBlock(lease, sample, now);
  const ceiling = remaining - count * MIN_TAIL_SHARE;
  const ordinary = alignKeep(normal, block, ceiling);
  const rates = (peerRate || openingRate) && donorRates(lease, now, sample);
  if (!rates) return ordinary;
  const { recent, rate, steady } = rates;
  let keep;
  if (!peerRate) {
    // With just one response, favour a peer only against a steady donor.
    // Leave trickles to SlowTail and longer tails to further normal loans.
    if (count !== 1 || openingRate < rate * 6 || normal >= 2 * MIN_RANGE ||
        recent <= PEER_MEAN_LIMIT || !steady ||
        lease.buffered || lease.stream.complete || lease.stream.errored) return ordinary;
    // Only reach the half-share cap at a tenfold measured advantage.
    // Preserve room for a second loan after the helper's estimated cost
    // plus another idle observation window and some setup time.
    const weight = Math.min(1, openingRate / rate / 10);
    const reserve = MIN_RANGE + Math.ceil(rate * (remaining / (2 * openingRate) + 2));
    keep = Math.max(Math.ceil(remaining / (1 + weight)), reserve);
  } else {
    if (peerRate < rate * 3) return ordinary;
    const weight = count === 1 ? Math.min(1, peerRate / rate / 4) : Math.min(5, peerRate / rate / 2);
    keep = Math.ceil(remaining / (1 + count * weight));
  }
  // Don't strand a trickle below SlowTail's evidence floor after its two
  // windows. If it can't finish within those windows, leave at least the
  // same minimum interval it would have retained in an equal split.
  const slowWindow = recent <= PEER_MEAN_LIMIT ? recent * 2 * SLOW_WINDOW_MS / 1000 : Infinity;
  if (keep > slowWindow) keep = Math.max(MIN_TAIL_SHARE, keep);
  // A first loan can also shrink the next one. Only change it for at
  // least a full tail window of predicted savings on the donor.
  const margin = rate * (peerRate ? 1.5 : MIN_TAIL_MS / 1000);
  if (normal - keep < margin) return ordinary;
  return alignKeep(keep, block, Math.min(ceiling, normal - margin, keep < MIN_TAIL_SHARE ? slowWindow : Infinity));
}

// Folding an adjacent completed prefix into the next interval changes neither
// its cursor nor the sum of durable bytes. Never change live writer objects.
export function checkpointParts(parts) {
  const saved = [];
  for (const { start, next, end } of parts) {
    const last = saved.at(-1);
    if (last && last.next === last.end) {
      last.next = next;
      last.end = end;
    } else saved.push({ start, next, end });
  }
  return saved;
}

function intervals(start, end, count) {
  return Array.from({ length: count }, (_, i) => {
    const from = start + Math.floor(i * (end - start) / count);
    return { start: from, next: from, end: start + Math.floor((i + 1) * (end - start) / count) };
  });
}

// Only subdivide holes when a saved layout would leave workers unused. The
// leading bytes and any already written islands remain exactly where they are.
export function spreadResume(saved, lanes) {
  const parts = checkpointParts(saved);
  const jobs = parts.filter(part => part.next < part.end).map(part => ({ part, count: 1 }));
  for (let slots = jobs.length; slots < lanes; slots++) {
    let largest = 0;
    let winner;
    for (const job of jobs) {
      const share = (job.part.end - job.part.next) / (job.count + 1);
      if (share >= MIN_RANGE && share > largest) {
        largest = share;
        winner = job;
      }
    }
    if (!winner) break;
    winner.count++;
  }
  for (const { part, count } of jobs) {
    if (count === 1) continue;
    const split = intervals(part.next, part.end, count);
    split[0].start = part.start;
    parts.splice(parts.indexOf(part), 1, ...split);
  }
  return parts;
}

// Called synchronously on the JS thread only while there are idle workers.
// A request already inside file.write owns its entire chunk until it settles.
export function lendTail(parts, lease, slots, now, peerRate = 0, openingRate = 0, finalPair = false) {
  const { part } = lease;
  const remaining = part.end - part.next;
  if (slots < 1 || lease.writing || lease.retired) return [];
  const short = remaining < MIN_RANGE;
  if (short && (!finalPair || slots !== 1 || !peerRate || remaining < 1.5 * MiB)) return [];
  const sample = lease.sample;
  if (!sample) {
    lease.sample = { now, next: part.next, localMs: lease.observing ? lease.localMs : null };
    return [];
  }
  const elapsed = now - sample.now;
  if (elapsed < WINDOW_MS) return [];
  const advance = part.next - sample.next;
  if (advance === 0 && elapsed < STALLED_MS) return [];
  lease.sample = { now, next: part.next, localMs: lease.observing ? lease.localMs : null };
  // Don't add handshakes to short, nearly complete or well-balanced jobs.
  if (advance * MIN_TAIL_MS > remaining * elapsed) return [];

  const moving = advance > 0;
  if (!moving && typeof lease.stream?.destroy !== 'function') return [];
  let count, keep;
  if (short) {
    if (!moving) return [];
    const loan = finalLoan(lease, now, sample, remaining, peerRate);
    if (!loan) return [];
    count = 1;
    keep = remaining - loan;
  } else {
    // Without corroborated peers, retain the normal 30% single-helper
    // loan or equal split. Weighting changes only the boundary.
    count = Math.min(slots, Math.floor(remaining / MIN_TAIL_SHARE) - Number(moving));
    if (!count) return [];
    const normal = !moving ? 0 : count === 1
      ? remaining - ordinaryLoan(remaining)
      : Math.floor(remaining / (count + 1));
    keep = moving ? weightedKeep(lease, now, sample, count, remaining, normal, peerRate, openingRate) : 0;
  }
  const helpers = intervals(part.next + keep, part.end, count);
  lease.sample = null;
  part.end = part.next + keep;
  const at = parts.indexOf(part);
  if (part.end === part.start) parts.splice(at, 1, ...helpers);
  else parts.splice(at + 1, 0, ...helpers);
  if (!keep) {
    lease.retired = true;
    lease.stream.destroy();
  }
  return helpers;
}

// A small hole can outlive all four ordinary loans. For a moving socket
// require actual progress in two slow windows. Silence is handled separately.
const MIN_REMAINDER = 256 * 1024;
const MAX_SLOW_RATE = 64 * 1024;
const MIN_REMAINING_SECONDS = 20;
// A completed sibling is stronger evidence than the file's peak. Require
// a recent, substantial transfer from the same validated final origin.
const PEER_MIN_RATE = 384 * 1024;
const PEER_TTL_MS = 20_000;
const PEER_STALL_MS = 12_500; // allow the normal fast-idle timeout to win
const PEAK_RATE = 256 * 1024;
const MIN_GAIN_SECONDS = 4;
const QUIET_MS = 500;
const BRIEF_WRITE_MS = 25;

function worthReplacing(previous, current, peerRate, remaining, quiet = 0) {
  // A burst crossing a sample boundary can make one window look fast.
  // Bound the peak as well as the time-weighted rate, so a real rebound
  // wins. Leave margin for a new request even at the measured peer rate.
  const peak = Math.max(previous.rate, current.rate);
  if (peak > PEAK_RATE || peak * 3 > peerRate) return false;
  const bytes = previous.delta + current.delta;
  const elapsed = previous.duration + current.duration;
  const mean = bytes * 1000 / elapsed;
  if (mean > PEER_MEAN_LIMIT || mean * 4 > peerRate) return false;
  // Never dilute either window's rate/contrast tests. After a burst, only
  // the ETA can use extra network wait observed at the very same cursor.
  const rate = quiet ? Math.max(bytes * 1000 / (elapsed + quiet), current.delta * 1000 / (current.duration + quiet))
    : Math.max(mean, current.rate);
  return remaining / rate - remaining / peerRate >= MIN_GAIN_SECONDS;
}

export class SlowTail {
  #start;
  #last;
  #lanes;
  #reference = 0;
  #tail = {};
  #peer;
  #helpers = [];
  #midpoint;
  #loan;

  constructor(now, bytes, lanes) {
    this.#start = { now, bytes };
    this.#last = now;
    this.#lanes = lanes;
  }

  // On a two-range file there is only one completed peer before the
  // first loan. Record a single cursor on the existing balance tick so
  // that a quick burst alone cannot make the whole response look fast.
  observePair(now, owners) {
    if (this.#lanes !== 2 || this.#midpoint || owners.size !== 2) return;
    for (const lease of owners) {
      const { part, wireEnd, from } = lease;
      if (part.next - from < (wireEnd - from) / 2 || !lease.validator || !lease.origin ||
          lease.writing || lease.buffered || lease.retired) continue;
      this.#midpoint = { part, next: part.next, now };
      break;
    }
  }

  completed(now, lease) {
    const advance = lease.part.next - lease.from;
    const loan = this.#loan;
    if (loan) {
      if (lease.retired || lease.part !== loan.donor || lease.part.next !== loan.part.start) this.#loan = null;
      else loan.donorRate = (lease.part.next - loan.next) * 1000 / Math.max(2000, now - loan.now);
    }
    // Keep only consecutive, fully consumed and strongly identified 206s.
    // Include request setup in the helper cost; reject instantaneous bursts.
    if (lease.origin && lease.validator && !lease.retired && lease.part.next === lease.wireEnd &&
        lease.part.end === lease.wireEnd && advance >= MIN_TAIL_SHARE &&
        lease.since <= lease.opened && now - lease.opened >= 250) {
      if (this.#helpers.length === 2) this.#helpers.shift();
      const mid = this.#midpoint;
      let sustained = 0;
      if (mid?.part === lease.part && mid.now - lease.opened >= 1000 && now - mid.now >= 1000 &&
          mid.next - lease.from >= MIN_TAIL_SHARE && lease.part.next - mid.next >= MIN_TAIL_SHARE) {
        const early = (mid.next - lease.from) * 1000 / (mid.now - lease.since);
        const late = (lease.part.next - mid.next) * 1000 / (now - mid.now);
        if (Math.max(early, late) <= Math.min(early, late) * 1.5) sustained = Math.min(early, late);
      }
      this.#helpers.push({ now, origin: lease.origin, validator: lease.validator, from: lease.from, end: lease.wireEnd,
        rate: advance * 1000 / (now - lease.since), sustained });
    } else this.#helpers.length = 0;
    if (!lease.origin || lease.retired || lease.part.next !== lease.part.end) return;
    if (advance < MiB) return;
    // Charge even a very short response at least two seconds. Use the
    // latest substantial completion, not a peak from an earlier wave.
    const rate = advance * 1000 / Math.max(2000, now - lease.since);
    // A shortened donor can still inform the ordinary comparison, but
    // only a fully consumed response can corroborate a burst recheck.
    const validator = lease.part.next === lease.wireEnd ? lease.validator : null;
    this.#peer = { origin: lease.origin, validator, now, rate };
  }

  helperRate(now, owner) {
    if (!owner.validator || this.#helpers.length !== 2 || this.#helpers.some(peer =>
      peer.origin !== owner.origin || peer.validator !== owner.validator || peer.rate < MiB ||
      peer.now < owner.opened || peer.now > now || now - peer.now > PEER_TTL_MS)) return 0;
    return Math.min(this.#helpers[0].rate, this.#helpers[1].rate);
  }

  // A fast sibling elsewhere in the file is insufficient. Both completed
  // helpers must cover the exact suffix already ceded by this live response.
  completedPair(owner) {
    const [first, last] = this.#helpers;
    return this.#lanes === 2 && !!last && first.end === owner.wireEnd &&
      first.from === last.end && last.from === owner.part.end &&
      Math.max(first.rate, last.rate) <= 1.5 * Math.min(first.rate, last.rate);
  }

  openingRate(now, owner) {
    const peer = this.#helpers[0];
    if (this.#helpers.length !== 1 || !(peer.sustained >= MiB) ||
        peer.validator !== owner.validator || peer.origin !== owner.origin ||
        this.#midpoint.now < owner.opened || now < peer.now || now - peer.now > PEER_TTL_MS) return 0;
    return peer.sustained;
  }

  // Watch only a first loan enlarged using two sustained sections.
  watchOpeningLoan(now, donor, part) {
    if (donor.next < donor.end && part.end - part.start > ordinaryLoan(part.end - donor.next)) {
      this.#loan = { now, next: donor.next, donor, part, peer: this.#helpers[0] };
    }
  }

  // bytes is the sum of real file cursors; the starting point includes
  // saved islands. Compare against a conservative rate per configured lane,
  // even if fewer were actually active. Don't extrapolate a short burst.
  observe(now, bytes, owner, loansLeft = 0, owners) {
    const gap = now - this.#last;
    this.#last = now;
    const advance = bytes - this.#start.bytes;
    const elapsed = now - this.#start.now;
    if (advance >= MiB) {
      const rate = advance * 1000 / Math.max(2000, elapsed) / this.#lanes;
      this.#reference = Math.max(this.#reference, rate);
    }
    if (elapsed >= 4000) this.#start = { now, bytes };

    // Keep normal sole-owner observation independent of any samples
    // collected during a loan, including the silence and trickle clocks.
    if (this.#measure(this.#tail, owner, now, gap, loansLeft)) return true;
    const loan = this.#loan;
    if (!loan) return false;
    if (now - loan.peer.now > PEER_TTL_MS || loan.donor.end !== loan.part.start) {
      this.#loan = null;
      return false;
    }
    let helper = owner;
    if (!helper && owners?.size === 2) {
      for (const lease of owners) if (lease.part === loan.part) helper = lease;
    }
    if (helper?.part !== loan.part || helper.validator !== loan.peer.validator ||
        helper.origin !== loan.peer.origin || helper.wireEnd !== loan.part.end) return false;
    helper.observing = true;
    // Collect windows while the original donor is still working. Never
    // replace the helper until the donor has actually finished.
    return this.#measure(loan, helper, now, gap, loansLeft) && owner === helper;
  }

  #measure(state, owner, now, gap, loansLeft) {
    const remaining = owner && owner.part.end - owner.part.next;
    const peer = state.peer ?? this.#peer;
    const comparable = peer && peer.origin === owner?.origin && now - peer.now <= PEER_TTL_MS &&
      peer.rate >= PEER_MIN_RATE && remaining >= MiB / 2 && remaining < MIN_RANGE;
    if (!owner || this.#lanes < 2 || gap > 1250 || (!comparable && (state.peer || this.#reference < MAX_SLOW_RATE)) ||
        owner.retired || remaining < MIN_REMAINDER || (loansLeft && remaining >= MIN_RANGE) ||
        typeof owner.stream.destroy !== 'function' || owner.stream.destroyed ||
        owner.stream.readableEnded) {
      state.sample = null;
      state.previous = null;
      return false;
    }
    const sample = state.sample;
    const verified = !state.peer && comparable && owner.validator && owner.validator === peer.validator &&
      !owner.stream.complete && !owner.stream.errored;
    // A tick can coincide with a short write in the middle of a burst.
    // Allow one tick per window, only if the queue drains by the next
    // tick and all intervening local work fits a tenth of a balance tick.
    if (owner.stream.readableLength > 0 && verified && sample?.owner === owner && sample.backlog === undefined &&
        owner.writing && now - owner.busySince <= BRIEF_WRITE_MS) {
      sample.backlog = owner.localMs;
      return false;
    }
    if (owner.stream.readableLength > 0 || (sample?.backlog != null &&
        (!verified || owner.writing || owner.buffered || owner.busySince !== undefined ||
         owner.localMs - sample.backlog > BRIEF_WRITE_MS))) {
      state.sample = null;
      state.previous = null;
      return false;
    }
    if (sample?.backlog != null) sample.backlog = null;
    // The timer can see the stream during a local write or token grant.
    // Exclude those waits even if they fit entirely between timer ticks.
    if (owner.writing || owner.busySince !== undefined) return false;
    const time = now - owner.localMs;
    const { next, end } = owner.part;
    if (sample?.owner !== owner) {
      state.sample = { owner, now, time, next };
      state.previous = null;
      return false;
    }
    const duration = time - sample.time;
    const delta = next - sample.next;
    const wall = now - sample.now;
    if (verified) {
      if (next !== (sample.cursor ?? sample.next)) {
        sample.cursor = next;
        sample.changed = time;
      } else if (time - (sample.changed ?? sample.time) >= QUIET_MS) sample.intermittent = true;
      // Two intermittent windows can end just after a burst, briefly
      // understating the gain. Recheck it on the existing ticks for at
      // most one second, without delaying or shifting the next window.
      if (!delta && sample.recheck && gap <= QUIET_MS && duration >= QUIET_MS && wall <= 2 * QUIET_MS &&
          duration >= wall * 0.75 && !owner.buffered &&
          worthReplacing(sample.recheck, state.previous, peer.rate, remaining, duration)) return true;
    }
    if (duration < SLOW_WINDOW_MS) {
      // Don't charge a fast prefix to the next two complete windows.
      // Discard an observation already too large for a slow window.
      if (comparable && delta > PEAK_RATE * SLOW_WINDOW_MS / 1000) {
        state.sample = { owner, now, time, next };
        state.previous = null;
      }
      return false;
    }
    // A delayed packet can disarm fileBody's fast-idle path. A genuinely
    // silent, small last lease still has to outwait that shorter timeout.
    if (!delta) return Boolean(!state.peer && comparable && duration >= PEER_STALL_MS && duration >= wall * 0.75);
    state.sample = { owner, now, time, next };
    const rate = delta * 1000 / duration;
    // Require network wait to dominate. Heavy local backpressure can also
    // make the sender go idle, even after subtracting the write time.
    const previous = state.previous;
    state.previous = null;
    if (duration < wall * 0.75) return false;
    const slow = this.#reference >= MAX_SLOW_RATE && rate <= MAX_SLOW_RATE && rate * 8 <= this.#reference &&
      rate * MIN_REMAINING_SECONDS <= end - next;
    state.previous = { rate, delta, duration, slow, intermittent: sample.intermittent };
    if (verified && previous?.intermittent && sample.intermittent) state.sample.recheck = previous;
    if (!state.peer) return Boolean(previous && ((slow && previous.slow) ||
      (comparable && worthReplacing(previous, state.previous, peer.rate, remaining))));

    // A shortened donor supersedes the fast peer in normal observation.
    // Require both the original sustained rate and useful savings even
    // at the slower donor's rate, measured across and after the split.
    if (!previous || !state.donorRate) return false;
    const peak = Math.max(rate, previous.rate);
    const donorRate = Math.min(state.donorRate, this.#peer.rate);
    return donorRate >= peak * 2 && remaining / peak - remaining / donorRate >= MIN_GAIN_SECONDS &&
      worthReplacing(previous, state.previous, peer.sustained, remaining);
  }
}
