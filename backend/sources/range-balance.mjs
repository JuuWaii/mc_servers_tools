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
