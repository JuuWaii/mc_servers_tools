import { setTimeout as delay } from 'node:timers/promises';

const MAX_ATTEMPTS = 24;
const MAX_STALLED_ATTEMPTS = 3;
const MIN_ADVANCE = 1024 * 1024;

// Only a new, reusable prefix earns another block of retries. A server that
// ignores Range and repeatedly sends the same bytes cannot reset this budget.
export class DownloadBudget {
  attempt = 1;
  #creditedBytes;
  #stalled = 0;

  constructor(prefixBytes = 0) { this.#creditedBytes = prefixBytes; }

  nextDelay(prefixBytes, delayMs = 250) {
    if (this.attempt >= MAX_ATTEMPTS) return null;
    if (prefixBytes >= this.#creditedBytes + MIN_ADVANCE) {
      this.#creditedBytes = prefixBytes;
      this.#stalled = 0;
    } else if (++this.#stalled >= MAX_STALLED_ATTEMPTS) {
      return null;
    }
    this.attempt++;
    return delayMs * Math.max(1, this.#stalled);
  }
}

const TRANSIENT = new Set(['NETWORK_ERROR', 'DNS_FAILED', 'ECONNRESET', 'EPIPE', 'ENETUNREACH',
  'EHOSTUNREACH', 'ECONNREFUSED', 'ERR_STREAM_PREMATURE_CLOSE', 'EAI_AGAIN', 'ETIMEDOUT', 'TIMEOUT']);

export function isTransientDownload(error) {
  const status = error.detail?.status;
  return TRANSIENT.has(error.code) || (error.code === 'HTTP_ERROR' && (status === 408 || status === 429 || (Number.isInteger(status) && status >= 500 && status < 600)));
}

// A provider asking for a long cooldown should get no more automatic requests.
// Retry-After is a lower bound, never a value to truncate and retry earlier.
export function backoff(error, wait, attempt, base) {
  const requested = error.detail?.wait ?? 0;
  if (wait === null || !Number.isSafeInteger(requested) || requested < 0 || requested > 60_000) return null;
  const limit = [429, 503].includes(error.detail?.status);
  const pause = limit ? Math.min(30_000, base * 4 * (2 ** Math.min(5, attempt - 1))) : wait;
  const ms = Math.max(wait, requested, pause);
  return Number.isFinite(ms) && ms <= 60_000 ? Math.ceil(ms) : null;
}

// Keep only the monotonic deadline and a closed set of public reasons.
// A wall-clock HTTP date has already been converted at the response boundary.
const now = () => Number(process.hrtime.bigint()) / 1e6;
export const retryRemaining = window => window ? Math.max(0, Math.ceil(window.until - now())) : 0;

export function retryWindow(error, ms) {
  const status = error.code === 'HTTP_ERROR' ? error.detail?.status : null;
  const reason = status === 429 ? 'rate-limit' : status >= 500 && status < 600 ? 'unavailable' : 'network';
  return { until: now() + ms, reason, yieldSlot: ms >= 1000 };
}

export async function waitForRetry(window, signal) {
  // Timers can wake just before the requested interval has elapsed.
  for (;;) {
    signal?.throwIfAborted();
    const remaining = retryRemaining(window);
    if (remaining <= 0) return;
    await delay(remaining, undefined, { signal });
  }
}
