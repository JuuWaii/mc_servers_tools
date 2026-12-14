const MiB = 1024 ** 2;
const MIN_RANGE = 4 * MiB;
const MIN_TAIL_SHARE = 2 * MiB;
const WINDOW_MS = 1250;
const MIN_TAIL_MS = 3200;
const STALLED_MS = 2500;
export const MAX_HANDOFFS = 4;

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
export function lendTail(parts, lease, slots, now) {
  const { part } = lease;
  const remaining = part.end - part.next;
  if (slots < 1 || lease.writing || lease.retired || remaining < MIN_RANGE) return [];
  if (!lease.sample) {
    lease.sample = { now, next: part.next };
    return [];
  }
  const elapsed = now - lease.sample.now;
  if (elapsed < WINDOW_MS) return [];
  const advance = part.next - lease.sample.next;
  if (advance === 0 && elapsed < STALLED_MS) return [];
  lease.sample = { now, next: part.next };
  // Don't add handshakes to short, nearly complete or well-balanced jobs.
  if (advance * MIN_TAIL_MS > remaining * elapsed) return [];

  // Spread work across spare sockets. With just one helper, cap its first
  // share near 30%: the replacement may be slower than the existing stream.
  // If it finishes quickly, a fresh idle window can justify another handoff.
  const moving = advance > 0;
  if (!moving && typeof lease.stream?.destroy !== 'function') return [];
  const count = Math.min(slots, Math.floor(remaining / MIN_TAIL_SHARE) - Number(moving));
  if (!count) return [];
  const keep = !moving ? 0 : count === 1
    ? remaining - Math.max(MIN_TAIL_SHARE, Math.floor(remaining * 0.3))
    : Math.floor(remaining / (count + 1));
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

// A small hole can outlive all four ordinary loans. A trickle is different
// from an idle socket: require actual progress in two slow windows before
// asking the worker to replace its connection. No stream history is retained.
const SLOW_WINDOW_MS = 2500;
const MIN_REMAINDER = 256 * 1024;
const MAX_SLOW_RATE = 64 * 1024;
const MIN_REMAINING_SECONDS = 20;

export class SlowTail {
  #start;
  #last;
  #lanes;
  #reference = 0;
  #sample;
  #slow = false;

  constructor(now, bytes, lanes) {
    this.#start = { now, bytes };
    this.#last = now;
    this.#lanes = lanes;
  }

  // bytes is the sum of real file cursors; the starting point includes
  // saved islands. Compare against a conservative rate per configured lane,
  // even if fewer were actually active. Don't extrapolate a short burst.
  observe(now, bytes, owner, loansLeft = 0) {
    const gap = now - this.#last;
    this.#last = now;
    const advance = bytes - this.#start.bytes;
    const elapsed = now - this.#start.now;
    if (advance >= MiB) {
      const rate = advance * 1000 / Math.max(2000, elapsed) / this.#lanes;
      this.#reference = Math.max(this.#reference, rate);
    }
    if (elapsed >= 4000) this.#start = { now, bytes };

    const remaining = owner && owner.part.end - owner.part.next;
    if (!owner || this.#lanes < 2 || gap > 1250 || this.#reference < MAX_SLOW_RATE ||
        owner.retired || remaining < MIN_REMAINDER || (loansLeft && remaining >= MIN_RANGE) ||
        typeof owner.stream.destroy !== 'function' || owner.stream.destroyed ||
        owner.stream.readableEnded || owner.stream.readableLength > 0) {
      this.#sample = null;
      this.#slow = false;
      return false;
    }
    // The timer can see the stream during a local write or token grant.
    // Exclude those waits even if they fit entirely between timer ticks.
    if (owner.writing || owner.busySince !== undefined) return false;
    const time = now - owner.localMs;
    const { next, end } = owner.part;
    if (this.#sample?.owner !== owner) {
      this.#sample = { owner, now, time, next };
      this.#slow = false;
      return false;
    }
    const duration = time - this.#sample.time;
    const delta = next - this.#sample.next;
    if (duration < SLOW_WINDOW_MS || !delta) return false;
    const wall = now - this.#sample.now;
    this.#sample = { owner, now, time, next };
    const rate = delta * 1000 / duration;
    // Require network wait to dominate. Heavy local backpressure can also
    // make the sender go idle, even after subtracting the write time.
    const slow = duration >= wall * 0.75 && rate <= MAX_SLOW_RATE && rate * 8 <= this.#reference &&
      rate * MIN_REMAINING_SECONDS <= end - next;
    const restart = slow && this.#slow;
    this.#slow = slow;
    return restart;
  }
}
