// UUIDv7 with a 12-bit same-millisecond counter (RFC 9562 layout).
// Ordering is only guaranteed for ids produced by this generator; business keys
// must not rely on id ordering for correctness (use created_at_ms).
import { randomBytes } from 'node:crypto';

const MAX_SEQ = 0x0fff;

let lastMs = 0;
let seq = 0;

/**
 * @param {number} [now] epoch milliseconds (injectable for tests)
 * @returns {string} UUIDv7 string
 */
export function uuidv7(now = Date.now()) {
  let ms = Math.trunc(now);
  // Clock regression: never go backwards; keep last timestamp and bump counter.
  if (ms < lastMs) ms = lastMs;
  if (ms === lastMs) {
    if (seq >= MAX_SEQ) {
      // Counter overflow within one millisecond: advance the timestamp by 1ms
      // instead of blocking the event loop. Still monotonic.
      ms = lastMs + 1;
      seq = 0;
    } else {
      seq += 1;
    }
  } else {
    seq = Math.floor(Math.random() * 0x100);
  }
  lastMs = ms;

  const buf = Buffer.alloc(16);
  buf.writeUIntBE(ms, 0, 6);
  buf.writeUInt16BE(seq & MAX_SEQ, 6); // rand_a
  randomBytes(4).copy(buf, 8);
  buf[6] = (buf[6] & 0x0f) | 0x70; // version 7
  buf[8] = (buf[8] & 0x3f) | 0x80; // RFC variant
  randomBytes(4).copy(buf, 12); // rand_b (32 of 62 bits; enough for uniqueness with counter)

  const hex = buf.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** RFC 4122 v4; stable identity when ordering is not wanted. */
export function uuidv4() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Test-only: reset generator state. */
export function _resetIdsForTests() {
  lastMs = 0;
  seq = 0;
}
