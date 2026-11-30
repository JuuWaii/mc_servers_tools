import { fileURLToPath } from 'node:url';
import { spawnOwnedTask } from './owned-task-processes.js';

const workerPath = fileURLToPath(new URL('./hot-backup-watchdog-worker.js', import.meta.url));
const START_TIMEOUT_MS = 2_000;
const EXIT_TIMEOUT_MS = 4_000;

async function bounded(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function spawnHotBackupWatchdog(stdin, { leaseMs = 120_000 } = {}) {
  // Node duplicates the stream's underlying descriptor to fd 3. The worker
  // inherits the already-owned input endpoint and never resolves a PID or path.
  const child = spawnOwnedTask('hot-backup-watchdog', process.execPath, [workerPath, String(leaseMs)], {
    detached: true,
    env: {},
    stdio: ['ignore', 'ignore', 'ignore', stdin, 'ipc'],
  });
  let ready;
  let closed;
  let exited;
  let armed = false;
  let disarmed = false;
  let closing = false;
  const failure = new AbortController();
  const handshake = new Promise(resolve => { ready = resolve; });
  const completion = new Promise(resolve => { closed = resolve; });
  const exit = new Promise(resolve => { exited = resolve; });
  child.on('message', (message) => {
    if (message === 'armed') {
      armed = true;
      ready(true);
    } else if (message === 'disarmed') {
      disarmed = true;
    }
  });
  child.on('error', () => {
    ready(false);
    if (!closing) failure.abort();
    if (!child.pid) exited();
  });
  child.once('exit', () => {
    if (!closing) failure.abort();
    exited();
  });
  child.once('close', (code) => {
    ready(false);
    closed({ code, disarmed });
  });
  const isArmed = () => armed && !failure.signal.aborted && child.connected && child.exitCode === null && child.signalCode === null;
  const disconnect = () => {
    if (child.connected) child.disconnect();
  };

  return {
    isArmed,
    failure: failure.signal,
    async waitUntilArmed() {
      return await bounded(handshake, START_TIMEOUT_MS) === true && isArmed();
    },
    startLease() {
      if (isArmed()) child.send('start-lease', (error) => { if (error) disconnect(); });
    },
    async disarm() {
      if (!isArmed()) return false;
      closing = true;
      child.send('disarm', (error) => { if (error) disconnect(); });
      const outcome = await bounded(completion, EXIT_TIMEOUT_MS);
      return outcome?.code === 0 && outcome.disarmed;
    },
    async rescue() {
      closing = true;
      disconnect();
      await bounded(exit, EXIT_TIMEOUT_MS);
    },
  };
}
