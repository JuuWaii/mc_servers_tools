import { ERRORS } from '../core/errors.js';

export function stopTimeout(value = 15000) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120000) {
    throw ERRORS.BAD_REQUEST('停服等待时间应为 1–120000 毫秒的整数');
  }
  return value;
}

// One attempt belongs to one child, never to an instance ID alone. Observers
// have independent deadlines. Their expiry never signals or detaches the child.
export class StopAttempt {
  constructor(pid, framer) {
    this.pid = pid;
    this.framer = framer;
    this.delivered = false;
    this.saved = false;
    this.forced = false;
    this.waiters = new Set();
    this.outcome = null;
  }

  wait(ms) {
    if (this.outcome) return Promise.resolve(this.outcome);
    return new Promise(resolve => {
      const finish = result => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve(result);
      };
      const timer = setTimeout(() => finish({
        state: 'stopping', stopped: false, pid: this.pid, graceful: false, save: 'unconfirmed',
      }), ms);
      this.waiters.add(finish);
    });
  }

  exitResult(code, signal) {
    const graceful = !this.forced && this.delivered && code === 0 && signal === null;
    return {
      state: this.forced || graceful ? 'stopped' : 'failed',
      stopped: true, pid: this.pid, graceful,
      save: graceful && this.saved ? 'confirmed' : 'unconfirmed',
      ...(this.forced ? { forced: true } : {}),
    };
  }

  complete(result) {
    if (this.outcome) return;
    this.outcome = result;
    for (const notify of this.waiters) notify(result);
  }
}
