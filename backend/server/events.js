// In-memory event bus with a bounded ring buffer for SSE replay.
export class EventBus {
  constructor({ bufferSize = 1000 } = {}) {
    this.bufferSize = bufferSize;
    this.seq = 0;
    this.ring = [];
    this.listeners = new Set();
  }

  /**
   * @param {string} topic e.g. instance.created
   * @param {unknown} data
   * @param {{instanceId?: string|null}} [meta]
   */
  publish(topic, data, { instanceId = null } = {}) {
    const event = { seq: ++this.seq, topic, instanceId, atMs: Date.now(), data };
    this.ring.push(event);
    if (this.ring.length > this.bufferSize) this.ring.shift();
    for (const listener of this.listeners) listener(event);
    return event;
  }

  /** @param {(event: any) => void} listener */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  firstSeq() {
    return this.ring.length ? this.ring[0].seq : this.seq + 1;
  }

  /** Events strictly after lastSeq (still in the ring). */
  since(lastSeq) {
    return this.ring.filter((e) => e.seq > lastSeq);
  }
}
