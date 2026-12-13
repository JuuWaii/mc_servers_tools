// One clock per backend, one outstanding request per response stream. Give
// each file its own share before scheduling the connections of that file.
// No bytes or stream chunks are copied into this queue.
const WINDOW_MS = 50;
const MAX_BURST_MS = WINDOW_MS * 1.5;
const BLOCK = 64 * 1024;
export const validLimit = value => Number.isSafeInteger(value) && value >= 0 && value <= 1024 * 1024;

export class Bandwidth {
  #pending = new Map();
  #credit = new Map();
  #timer;
  #last = performance.now();
  #refilled = this.#last;
  #tokens = 0;
  #limit = 0;
  #window = WINDOW_MS;
  #whole = false;

  get limitKiBps() { return this.#limit; }

  setLimit(value) {
    if (!validLimit(value)) throw new RangeError('Invalid download rate');
    if (this.#limit === value) return;
    this.#limit = value;
    this.#credit.clear();
    this.#tokens = 0;
    this.#last = this.#refilled = performance.now();
    // When a window can fund a full block for each of the two active
    // files, stagger their lanes instead of chopping every TCP chunk.
    const pairMs = 2 * BLOCK * 1000 / (value * 1024);
    this.#whole = pairMs <= WINDOW_MS;
    this.#window = this.#whole ? Math.max(10, pairMs) : WINDOW_MS;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!value) this.#distribute();
    else this.#schedule();
  }

  #schedule() {
    if (!this.#pending.size || this.#timer) return;
    // Even overdue requests join the same turn: the first disk completion
    // must not reserve the whole budget before its siblings can queue.
    const wait = this.#window - (performance.now() - this.#last);
    this.#timer = setTimeout(() => this.#distribute(), Math.max(1, Math.ceil(wait)));
  }

  // File credit is a claim on these same tokens, never a second bucket.
  // Refill immediately before spending, even on the synchronous fast path,
  // so taking a delayed grant cannot be followed by a second idle burst.
  #refill(now) {
    const rate = this.#limit * 1024 / 1000;
    this.#tokens = Math.min(this.#tokens + (now - this.#refilled) * rate, MAX_BURST_MS * rate);
    this.#refilled = now;
  }

  // The file identity is internal to the transfer center. No task ID or
  // priority supplied by a remote client can buy additional shares.
  take(file, bytes, signal) {
    signal.throwIfAborted();
    if (!this.#limit) return bytes;
    const now = performance.now();
    const available = now - this.#last < this.#window ? this.#credit.get(file) ?? 0 : 0;
    if (available > 0 && !this.#pending.has(file) && (!this.#whole || available >= Math.min(bytes, BLOCK))) {
      const count = Math.min(bytes, available);
      this.#refill(now);
      this.#tokens -= count;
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
      this.#schedule();
    });
  }

  release(file) { this.#credit.delete(file); }

  #distribute() {
    this.#timer = undefined;
    const now = performance.now();
    this.#refill(now);
    // Return unused shares to the common pool. Keep the last fraction of
    // a block for a waiting file so smaller network chunks cannot starve it.
    let carry = 0;
    for (const [file, bytes] of this.#credit) {
      if (this.#whole && bytes < BLOCK && now - this.#last < MAX_BURST_MS && this.#pending.has(file)) carry += bytes;
      else this.#credit.delete(file);
    }
    let budget = Math.floor(this.#tokens) - carry;
    this.#last = now;
    let files = this.#pending.size;
    for (const [file, group] of this.#pending) {
      const earned = Math.floor(budget / files--);
      budget -= earned;
      let share = earned + (this.#credit.get(file) ?? 0);
      for (const request of group) {
        // FIFO for block grants. At low rates serve every lane on every
        // tick, even at 1 KiB/s with two four-connection transfers.
        if (this.#whole && share < Math.min(request.bytes, BLOCK)) break;
        const count = !this.#limit ? request.bytes :
          Math.min(request.bytes, this.#whole ? share : Math.floor(share / group.size));
        if (this.#limit) {
          share -= count;
          this.#tokens -= count;
        }
        group.delete(request);
        request.grant(count);
      }
      if (!group.size) this.#pending.delete(file);
      if (share) this.#credit.set(file, share);
      else this.#credit.delete(file);
    }
    this.#schedule();
  }
}
