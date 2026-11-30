// Per-instance maintenance mutex shared by save schedules, snapshots and
// restores. Storage routes may optionally wrap manual create/restore with
// the same lock. Waiting can be cancelled with an AbortSignal.
function abortError() {
  const error = new Error('maintenance lock wait aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

export class InstanceMaintenance {
  constructor() {
    this.chains = new Map();
    this.counts = new Map();
  }

  /** True while a lock is held or a waiter is queued for this instance. */
  isBusy(instanceId) {
    return (this.counts.get(instanceId) ?? 0) > 0;
  }

  /**
   * @param {string} instanceId
   * @param {() => Promise<any>} fn
   * @param {{signal?: AbortSignal}} [options]
   */
  withLock(instanceId, fn, { signal = null } = {}) {
    const count = (this.counts.get(instanceId) ?? 0) + 1;
    this.counts.set(instanceId, count);

    const previous = this.chains.get(instanceId) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.chains.set(instanceId, chained);

    let abortReject = null;
    const aborted = signal
      ? new Promise((_, reject) => {
          abortReject = () => reject(abortError());
          if (signal.aborted) abortReject();
          else signal.addEventListener('abort', abortReject, { once: true });
        })
      : null;

    const run = (async () => {
      if (aborted) await Promise.race([previous, aborted]);
      else await previous;
      if (signal?.aborted) throw abortError();
      return fn();
    })();

    // Release only after both the predecessor and this run settle, so a
    // cancelled waiter never lets later work overtake still-running work.
    Promise.allSettled([previous, run]).then(() => {
      if (signal && abortReject) signal.removeEventListener('abort', abortReject);
      const remaining = (this.counts.get(instanceId) ?? 1) - 1;
      if (remaining <= 0) this.counts.delete(instanceId);
      else this.counts.set(instanceId, remaining);
      release();
      if (this.chains.get(instanceId) === chained) this.chains.delete(instanceId);
    });
    return run;
  }
}
