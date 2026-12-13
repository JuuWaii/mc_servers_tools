// The first write after an initial request, resume or retry starts the clock.
// A checkpoint is a byte offset, never part of the rate. Aggregating writes by
// elapsed time keeps a fast lane from outweighing a slower lane's contribution.
const SAMPLE_MS = 500;
const MAX_INTERVALS = 6;
const STALE_MS = 3500;

export class TransferRate {
  #points = [];
  #written = 0;
  #lastWrite = null;

  reset() {
    this.#points.length = 0;
    this.#written = 0;
    this.#lastWrite = null;
  }

  write(bytes, at = performance.now()) {
    if (bytes < this.#written || this.#lastWrite !== null && at - this.#lastWrite >= STALE_MS) this.reset();
    if (bytes <= this.#written) return;
    this.#lastWrite = at;
    this.#written = bytes;
    const last = this.#points.at(-1);
    if (last && at - last.at < SAMPLE_MS) return;
    this.#points.push({ at, bytes });
    if (this.#points.length > MAX_INTERVALS + 1) this.#points.shift();
  }

  read(remaining, at = performance.now()) {
    if (this.#lastWrite !== null && at - this.#lastWrite >= STALE_MS) {
      return { speed: 0, eta: null, meter: 'stalled' };
    }
    if (this.#points.length < 2) return { speed: 0, eta: null, meter: 'starting' };
    const first = this.#points[0];
    const last = this.#points.at(-1);
    // Include silence since the most recent write instead of holding a stale
    // peak while waiting for the source to send more data.
    const elapsed = last.at - first.at;
    const idle = Math.max(0, at - this.#lastWrite - SAMPLE_MS);
    const speed = Math.round((last.bytes - first.bytes) * 1000 / (elapsed + idle));
    const stable = this.#points.length >= 3 && elapsed >= 1200 && idle < 1000;
    const eta = stable && remaining > 0 && speed > 0 ? Math.ceil(remaining / speed) : null;
    return { speed, eta, meter: 'active' };
  }
}
