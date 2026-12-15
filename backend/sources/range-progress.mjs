// The download owns all cursors. Sample their current values synchronously
// when a reader asks, with no extra timers or per-chunk progress messages.
const live = new WeakMap();
const MAX_SEGMENTS = 24; // 16 checkpoint entries + at most 4 splits and 4 handoffs.

export function followSegments(task, parts, assigned) {
  // A resumed hole may split later. Keep the live array, but publish only
  // once segmentSnapshot sees at least two actual intervals.
  live.set(task, { parts, assigned });
}

export function forgetSegments(task) {
  live.delete(task);
}

// Only byte counts and worker assignment cross this boundary. Never retain
// stream objects, URLs or paths in task history or expose mutable cursors.
export function segmentSnapshot(task, bytes, paused = false) {
  const tracking = live.get(task);
  if (!tracking || task.fallback || !task.reservation) return;
  const { parts, assigned } = tracking;
  if (parts.length < 2 || parts.length > MAX_SEGMENTS) return;
  let cursor = 0, sum = 0;
  const segments = [];
  for (const part of parts) {
    const { start, next, end } = part;
    if (start !== cursor || !Number.isSafeInteger(next) || !Number.isSafeInteger(end) ||
        start >= end || next < start || next > end) return;
    sum += next - start;
    segments.push({ size: end - start, bytes: next - start, active: !paused && next < end && assigned.has(part) });
    cursor = end;
  }
  // A partial file.write or a fallback may have advanced a cursor before
  // the next progress event. Wait for a consistent snapshot in that case.
  if (cursor === task.total && sum === bytes) return segments;
}
