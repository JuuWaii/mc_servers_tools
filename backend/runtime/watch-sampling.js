// One daemon-owned timer for both boards. A visitor cannot start a timer,
// select a port, trigger a query on demand, or add per-viewer work.
const MAX_PARALLEL = 2;
const PERIOD = 2000;
const INTERVAL = 12000;
const VISIBLE = 18000;

export class WatchSampling {
  #timer;
  #glance = [];
  #glanceUntil = 0;
  #recent = new Map();
  #busy = new Set();
  #processes;
  #instances;
  #demand;
  #closing;
  #clock;
  #setTimer;
  #clearTimer;

  constructor({ processManager, instances, demand, closing, now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.#processes = processManager;
    this.#instances = instances;
    this.#demand = demand;
    this.#closing = closing;
    this.#clock = now;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
  }

  // Only called by the authenticated local issuer or the local desktop.
  wake() {
    if (this.#timer != null || this.#closing()) return;
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      try {
        if (!this.#closing() && this.#tick()) this.wake();
      } catch {
        // Sampling never controls the daemon or emits request/instance data.
        if (!this.#closing()) this.wake();
      }
    }, PERIOD);
    this.#timer.unref?.();
  }

  noteGlance(rows) {
    this.#glance = rows.filter(row => row.state === 'running')
      .map(({ id, createdAtMs }) => ({ id, createdAtMs }));
    this.#glanceUntil = this.#clock() + VISIBLE;
    if (this.#glance.length) this.wake();
  }

  stop() {
    if (this.#timer != null) this.#clearTimer(this.#timer);
    this.#timer = undefined;
  }

  #tick() {
    const now = this.#clock();
    const { targets, hasGrants } = this.#demand();
    if (now >= this.#glanceUntil) this.#glance = [];
    const active = new Map([...targets, ...this.#glance].map(t => [t.id, t.createdAtMs]));
    for (const [id, until] of this.#recent) {
      if ((!active.has(id) && now >= until) || until - now > INTERVAL) this.#recent.delete(id);
    }
    if (!active.size) return hasGrants || this.#recent.size > 0;
    // Oldest attempt first, regardless of how many people view the same server.
    const order = [...active.keys()].sort((a, b) =>
      (this.#recent.get(a) ?? 0) - (this.#recent.get(b) ?? 0));
    for (const id of order) {
      if (this.#busy.size >= MAX_PARALLEL) break;
      if (this.#busy.has(id) || (this.#recent.get(id) ?? 0) > now) continue;
      const running = this.#processes.watchSnapshot(id, now);
      if (!running || running.stopping) continue;
      const row = this.#instances.get(id);
      if (!row || row.deletedAtMs != null || row.createdAtMs !== active.get(id) || row.state !== 'running') continue;
      this.#recent.set(id, now + INTERVAL);
      this.#busy.add(id);
      this.#sample(id);
    }
    return true;
  }

  async #sample(id) {
    try {
      await this.#processes.sampleBoardPlayers(id);
    } catch {
      // Unavailable samples expire. Never invent a zero count.
    } finally {
      this.#busy.delete(id);
    }
  }
}
