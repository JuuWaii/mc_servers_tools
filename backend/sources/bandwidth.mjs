import { randomInt } from 'node:crypto';

// One clock per backend, one outstanding request per response stream. Give
// each file its own share before scheduling the connections of that file.
// No bytes or stream chunks are copied into this queue.
const WINDOW_MS = 50;
const MIN_WINDOW_MS = 10;
const MAX_BURST_MS = WINDOW_MS * 1.5;
const BLOCK = 64 * 1024;
export const validLimit = value => Number.isSafeInteger(value) && value >= 0 && value <= 1024 * 1024;

export class Bandwidth {
  #pending = new Map();
  #credit = new Map();
  #writing;
  #timer;
  #due;
  #last = performance.now();
  #refilled = this.#last;
  #tokens = 0;
  #limit = 0;
  #refresh;
  #revision = 0;
  #window = WINDOW_MS;
  #whole = false;
  #preferred;
  #offers = new WeakMap();

  get limitKiBps() {
    this.#refresh?.();
    return this.#limit;
  }
  // Detect even a short-lived game or user cap between two range samples.
  get revision() {
    this.#refresh?.();
    return this.#revision;
  }

  // A revision names this file's live choice, not the cap itself. In
  // particular, switching A to preferred invalidates B's old offer as well.
  offer(file) {
    let revision = this.#offers.get(file);
    if (!revision) {
      revision = randomInt(1, 2 ** 47);
      this.#offers.set(file, revision);
    }
    return { revision, preferred: this.#preferred === file };
  }

  invalidateOffers(file) {
    if (file) this.#offers.delete(file);
    else this.#offers = new WeakMap();
  }

  prefer(file) {
    this.#preferred = file;
    this.invalidateOffers();
    // Do not refill or restart the clock. Grants already in use stand;
    // the next distribution apportions the same remaining bucket.
  }

  withdraw(file) {
    this.#offers.delete(file);
    if (file === this.#preferred) this.prefer(undefined);
  }

  setLimit(value, refresh) {
    if (!validLimit(value)) throw new RangeError('Invalid download rate');
    this.#refresh = refresh;
    if (this.#limit === value) return false;
    this.#limit = value;
    this.#revision++;
    if (!value) this.#preferred = undefined;
    this.invalidateOffers();
    this.#credit.clear();
    this.#writing = undefined;
    this.#tokens = 0;
    this.#last = this.#refilled = performance.now();
    // When a window can fund a full block for each of the two active
    // files, stagger their lanes instead of chopping every TCP chunk.
    const pairMs = 2 * BLOCK * 1000 / (value * 1024);
    this.#whole = pairMs <= WINDOW_MS;
    this.#window = this.#whole ? Math.max(MIN_WINDOW_MS, pairMs) : WINDOW_MS;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!value) this.#distribute();
    else this.#schedule();
    return true;
  }

  #schedule() {
    if (!this.#pending.size) return;
    const pair = this.#whole && this.#pending.size === 2;
    if (this.#timer && !pair) return;
    let interval = this.#window;
    if (pair) {
      // A late turn can leave both files just short of their next block.
      // Waiting another full window risks hitting the bucket ceiling. Count
      // only credit both files still hold, never a fast lane's surplus alone.
      let common = BLOCK;
      for (const file of this.#pending.keys()) common = Math.min(common, this.#credit.get(file) ?? 0);
      const fundedMs = 2 * common * 1000 / (this.#limit * 1024);
      interval = Math.max(MIN_WINDOW_MS, interval / 2, interval - fundedMs);
    }
    // Even overdue requests join the same turn: the first disk completion
    // must not reserve the whole budget before its siblings can queue.
    const now = performance.now();
    const wait = Math.max(1, Math.ceil(interval - (now - this.#last)));
    if (this.#timer && this.#due <= now + wait) return;
    clearTimeout(this.#timer);
    this.#due = now + wait;
    this.#timer = setTimeout(() => {
      // A wall-clock jump can happen with every lane waiting for credit.
      // setLimit already drains or reschedules this queue on a rate change.
      const revision = this.#revision;
      this.#refresh?.();
      if (revision === this.#revision) this.#distribute();
    }, wait);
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
    this.#refresh?.();
    if (!this.#limit) return bytes;
    const now = performance.now();
    const available = now - this.#last < this.#window ? this.#credit.get(file) ?? 0 : 0;
    if (available > 0 && !this.#pending.has(file) && (!this.#whole || available >= Math.min(bytes, BLOCK))) {
      const count = Math.min(bytes, available);
      this.#refill(now);
      this.#tokens -= count;
      this.#credit.set(file, available - count);
      if (this.#whole && this.#pending.size === 1) this.#writing = file;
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
      // Coalesced writes can drain both queues, then refill them a whole
      // window later. Even a 1 ms timer may cost another I/O turn and lose
      // refill at the burst ceiling. Settle the overdue turn once both
      // files have a backlog. A lone writer or a pair of single-stream
      // pack files must still leave time for the other files to join.
      if (group.size === 1) this.#schedule();
      else if (this.#whole && this.#pending.size === 2 && now - this.#last >= this.#window &&
          [...this.#pending.values()].every(queue => queue.size >= 2)) {
        clearTimeout(this.#timer);
        this.#distribute();
      }
    });
  }

  release(file) {
    this.withdraw(file);
    this.#credit.delete(file);
    if (this.#writing === file) this.#writing = undefined;
  }

  #distribute() {
    this.#timer = undefined;
    const now = performance.now();
    this.#refill(now);
    // A timer may run just before a single stream's write completion. A
    // four-lane peer still has requests queued then. Let the writer spend
    // its share for one turn only; without a new grant it expires next turn.
    const fresh = this.#whole && now - this.#last < MAX_BURST_MS;
    const writer = fresh && this.#pending.size === 1 && !this.#pending.has(this.#writing)
      ? this.#writing : undefined;
    this.#writing = undefined;
    // Return unused shares to the common pool. Keep the last fraction of
    // a block for a waiting file so smaller network chunks cannot starve it.
    let carry = 0;
    for (const [file, bytes] of this.#credit) {
      if (fresh && bytes < BLOCK && (this.#pending.has(file) || file === writer)) carry += bytes;
      else this.#credit.delete(file);
    }
    let budget = Math.floor(this.#tokens) - carry;
    // Count files, not lanes. A writer between two reads is eligible for
    // exactly one turn like any other file, with the same relative weight.
    const preferred = this.#preferred;
    let weight = this.#pending.size + (preferred && this.#pending.has(preferred) ? 2 : 0);
    if (writer !== undefined) {
      const writerWeight = writer === preferred ? 3 : 1;
      const reserved = Math.floor(budget * writerWeight / (weight + writerWeight));
      budget -= reserved;
      this.#credit.set(writer, reserved + (this.#credit.get(writer) ?? 0));
    }
    this.#last = now;
    const files = this.#pending.size;
    // The whole-block threshold funds a pair. With more independent files
    // their combined minimum could exceed the 75 ms bucket forever. Split
    // this turn's grants instead of waiting for four complete blocks.
    const whole = this.#whole && files <= 2;
    const pair = this.#whole && files === 2;
    // At the whole-block threshold a window funds two blocks. The smaller
    // share can earn just half a block. If every turn runs late enough to
    // discard carry, waiting for a full block would starve that file.
    const weightedPair = pair && weight > files;
    for (const [file, group] of this.#pending) {
      const fileWeight = preferred && file === preferred ? 3 : 1;
      const minimum = weightedPair && fileWeight === 1 ? BLOCK / 2 : BLOCK;
      const earned = Math.floor(budget * fileWeight / weight);
      weight -= fileWeight;
      budget -= earned;
      let share = earned + (this.#credit.get(file) ?? 0);
      for (const request of group) {
        // FIFO for block grants. At low rates serve every lane on every
        // tick, even at 1 KiB/s with two four-connection transfers.
        if (whole && share < Math.min(request.bytes, minimum)) break;
        const count = !this.#limit ? request.bytes :
          Math.min(request.bytes, whole ? share : Math.floor(share / group.size));
        if (this.#limit) {
          share -= count;
          this.#tokens -= count;
        }
        group.delete(request);
        request.grant(count);
      }
      if (!group.size) {
        this.#pending.delete(file);
        if (pair) this.#writing = file;
      }
      if (share) this.#credit.set(file, share);
      else this.#credit.delete(file);
    }
    this.#schedule();
  }
}
