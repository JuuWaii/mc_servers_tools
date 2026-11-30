/**
 * Bounded in-memory store for genuine applied-file rollback handles (R7).
 * It never persists source text; handles live only in this process memory.
 * Capacity is reserved BEFORE an apply, so a full store cannot silently apply a
 * file and then discard its rollback document. Expired entries are pruned
 * lazily; entries are never silently evicted to make room.
 */
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;

export function createRollbackStore({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES, clock = () => Date.now() } = {}) {
  if (!Number.isInteger(ttlMs) || ttlMs < 1000) throw new Error('rollback store: invalid ttlMs');
  if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('rollback store: invalid maxEntries');
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('rollback store: invalid maxBytes');
  const entries = new Map();
  const reservations = new Map();
  let nextReservation = 1;
  let reservedBytes = 0;

  function prune() {
    const at = clock();
    for (const [runId, entry] of entries) {
      if (entry.expiresAtMs <= at) entries.delete(runId);
    }
  }
  function bytesInUse() {
    let total = 0;
    for (const entry of entries.values()) total += entry.bytes;
    return total;
  }
  function capacityFree(bytes) {
    prune();
    return entries.size + reservations.size < maxEntries && bytesInUse() + reservedBytes + bytes <= maxBytes;
  }

  return {
    /** Reserve capacity before apply; null means the caller must fail before writing.
     * Reservations are caller-turn scoped and never TTL-expire while an apply is
     * in flight; the caller must commit or cancel (no background timer). */
    reserve(bytes) {
      if (!Number.isInteger(bytes) || bytes < 0) throw new Error('rollback store: invalid bytes');
      if (!capacityFree(bytes)) return null;
      const id = nextReservation++;
      reservations.set(id, bytes);
      reservedBytes += bytes;
      return id;
    },
    cancel(reservationId) {
      const bytes = reservations.get(reservationId);
      if (bytes === undefined) return false;
      reservations.delete(reservationId);
      reservedBytes -= bytes;
      return true;
    },
    /** Commit a reserved handle. The reservation must still exist; callers fail closed otherwise. */
    commit(reservationId, entry) {
      const bytes = reservations.get(reservationId);
      if (bytes === undefined) return false;
      const release = () => { reservations.delete(reservationId); reservedBytes -= bytes; };
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
        || typeof entry.runId !== 'string' || entry.runId.length === 0 || entry.runId.length > 200
        || typeof entry.rollback !== 'function') { release(); return false; }
      // A duplicate runId is never replaced; the caller gets false and must undo.
      if (entries.has(entry.runId)) { release(); return false; }
      release();
      entries.set(entry.runId, Object.freeze({ ...entry, bytes, expiresAtMs: clock() + ttlMs }));
      return true;
    },
    /** Expire lazily; an invalid/duplicate runId is never admitted. */
    has(runId) { prune(); return typeof runId === 'string' && runId.length > 0 && entries.has(runId); },
    get(runId) {
      prune();
      if (typeof runId !== 'string' || runId.length === 0) return undefined;
      return entries.get(runId);
    },
    /** Synchronous one-use claim; prune/time-check at claim, only first gets true. */
    consume(runId, entry) {
      prune();
      if (typeof runId !== 'string' || runId.length === 0) return false;
      const current = entries.get(runId);
      if (current !== entry || entry === null || typeof entry !== 'object' || typeof entry.rollback !== 'function') return false;
      if (typeof entry.expiresAtMs !== 'number' || entry.expiresAtMs <= clock()) { entries.delete(runId); return false; }
      entries.delete(runId);
      return true;
    },
    size() { prune(); return entries.size; },
    bytes() { prune(); return bytesInUse(); },
    reserved() { return reservedBytes; },
  };
}

export { DEFAULT_TTL_MS, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_BYTES };
