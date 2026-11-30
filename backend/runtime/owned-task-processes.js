import { spawn } from 'node:child_process';

const active = new Set();

// The owner task retains its existing stop/cancellation protocol. The daemon
// independently waits for the real child handle and its stdio to close.
export function spawnOwnedTask(kind, file, args, options) {
  const child = spawn(file, args, options);
  const record = { kind, pid: child.pid ?? null, exited: false };
  active.add(record);
  child.once('close', (exitCode, signal) => {
    record.exited = true;
    record.exitCode = exitCode;
    record.signal = signal;
    active.delete(record);
  });
  return child;
}

export function activeOwnedTasks() { return Array.from(active); }
