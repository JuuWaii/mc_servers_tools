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
  if (wait === null || requested > 60_000) return null;
  const limit = [429, 503].includes(error.detail?.status);
  const pause = limit ? Math.min(30_000, base * 4 * (2 ** Math.min(5, attempt - 1))) : wait;
  return Math.max(wait, requested, pause);
}
