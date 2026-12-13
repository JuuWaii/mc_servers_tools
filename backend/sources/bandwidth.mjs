// One clock per backend, one outstanding request per response stream. Divide
// each short window between files first, then between that file's connections.
// No bytes or stream chunks are copied into this queue.
const WINDOW_MS = 50;
export const validLimit = value => Number.isSafeInteger(value) && value >= 0 && value <= 1024 * 1024;

export class Bandwidth {
  #pending = new Map();
  #credit = new Map();
  #timer;
  #last = performance.now();
  #fraction = 0;
  #limit = 0;

  get limitKiBps() { return this.#limit; }

  setLimit(value) {
    if (!validLimit(value)) throw new RangeError('Invalid download rate');
    if (this.#limit === value) return;
    this.#limit = value;
    this.#credit.clear();
    this.#fraction = 0;
    this.#last = performance.now();
    if (!value) this.#distribute();
    else if (this.#pending.size) {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#distribute(), WINDOW_MS);
    }
  }

  // The file identity is internal to the transfer center. No task ID or
  // priority supplied by a remote client can buy additional shares.
  take(file, bytes, signal) {
    signal.throwIfAborted();
    if (!this.#limit) return bytes;
    // Reuse a grant across consecutive small files of the same operation
    // only inside its original window. A later GET never inherits an idle burst.
    const available = performance.now() - this.#last < WINDOW_MS ? this.#credit.get(file) ?? 0 : 0;
    if (available > 0) {
      const count = Math.min(bytes, available);
      this.#credit.set(file, available - count);
      return count;
    }
    return new Promise((resolve, reject) => {
      const group = this.#pending.get(file) ?? new Set();
      this.#pending.set(file, group);
      const request = { bytes, grant(count) {
        signal.removeEventListener('abort', abort);
        resolve(count);
      } };
      const abort = () => {
        group.delete(request);
        if (!group.size) this.#pending.delete(file);
        if (!this.#pending.size) {
          clearTimeout(this.#timer);
          this.#timer = undefined;
        }
        reject(signal.reason);
      };
      group.add(request);
      signal.addEventListener('abort', abort, { once: true });
      if (!this.#timer) {
        const wait = WINDOW_MS - (performance.now() - this.#last);
        if (wait <= 0) this.#distribute();
        else this.#timer = setTimeout(() => this.#distribute(), Math.ceil(wait));
      }
    });
  }

  release(file) { this.#credit.delete(file); }

  #distribute() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const now = performance.now();
    // Don't bank idle time. Allow a small amount of scheduler jitter.
    const exact = Math.min(now - this.#last, WINDOW_MS * 1.5) * this.#limit * 1024 / 1000 + this.#fraction;
    let budget = Math.floor(exact);
    this.#last = now;
    this.#fraction = exact - budget;
    this.#credit.clear();
    let files = this.#pending.size;
    for (const [file, group] of this.#pending) {
      let share = Math.floor(budget / files--);
      budget -= share;
      let lanes = group.size;
      // At most two files with four lanes each. Even 1 KiB/s yields
      // more than one byte per lane in a 50 ms window.
      for (const request of group) {
        const count = this.#limit ? Math.min(request.bytes, Math.floor(share / lanes--)) : request.bytes;
        if (this.#limit) share -= count;
        request.grant(count);
      }
      if (share) this.#credit.set(file, share);
    }
    this.#pending.clear();
  }
}
