import { fstatSync, write } from 'node:fs';
import { performance } from 'node:perf_hooks';

const INPUT_FD = 3;
const SAVE_ON = Buffer.from('save-on\n');
const WRITE_TIMEOUT_MS = 2_000;
const leaseMs = Number(process.argv[2]);

if (!process.connected || !Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 120_000) process.exit(1);
const input = fstatSync(INPUT_FD);
if (!input.isSocket() && !input.isFIFO()) process.exit(1);

let armed = true;
let lease;
process.once('disconnect', rescue);
process.on('message', (message) => {
  if (!armed) return;
  // A lease may only expire once the manager has confirmed save-off. An
  // expiry before that write could resume saving before it was disabled.
  if (message === 'start-lease' && !lease) lease = setTimeout(rescue, leaseMs);
  if (message !== 'disarm') return;
  armed = false;
  clearTimeout(lease);
  process.send('disarmed', (error) => {
    if (error) process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
});
process.send('armed', (error) => { if (error) rescue(); });

function rescue() {
  if (!armed) return;
  armed = false;
  clearTimeout(lease);
  const deadline = performance.now() + WRITE_TIMEOUT_MS;
  setTimeout(() => process.exit(1), WRITE_TIMEOUT_MS);
  function writeRemaining(offset) {
    write(INPUT_FD, SAVE_ON, offset, SAVE_ON.length - offset, null, (error, bytes) => {
      if (error && !['EAGAIN', 'EWOULDBLOCK', 'EINTR'].includes(error.code)) process.exit(1);
      if (bytes === SAVE_ON.length - offset) process.exit(0);
      if (performance.now() >= deadline) process.exit(1);
      setTimeout(() => writeRemaining(offset + (bytes ?? 0)), 20);
    });
  }
  writeRemaining(0);
}
