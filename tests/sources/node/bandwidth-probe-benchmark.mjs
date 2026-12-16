// Manual only: node tests/sources/node/bandwidth-probe-benchmark.mjs source write retry pause
// Serial loopback fault injection. The 5.1 s pause sleeps only this process.
import assert from 'node:assert/strict';
import { open } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { transferFor } from '../../../backend/sources/transfer-center.mjs';
import { fixture, MiB, waitFor } from '../transfer-fixture.mjs';
import { observeBudget } from './bandwidth-probe.mjs';

for (const mode of process.argv.slice(2)) test(mode, { timeout: 30_000 }, async t => {
  assert.ok(['pause', 'source', 'write', 'retry'].includes(mode));
  const pause = mode === 'pause';
  const f = await fixture(t, { size: (pause ? 32 : 16) * MiB, policy(index, headers) {
    if (mode === 'source') {
      let count = 0;
      return { mapChunk(chunk) { this.delay = ++count === 3 ? 350 : 0; return chunk; } };
    }
    if (mode === 'retry' && !headers['if-range']) return { cut: 128 * 1024, delay: 12 };
    return {};
  } });
  if (mode === 'write') {
    const handle = await open(import.meta.filename, 'r');
    const proto = Object.getPrototypeOf(handle);
    await handle.close();
    const write = proto.write;
    t.mock.method(proto, 'write', async function (...args) {
      // Hold the first positional write of each lane, not metadata I/O.
      if (args[3] % (f.size / 4) === 0) await sleep(350);
      return write.apply(this, args);
    });
  }
  await f.center.configure({ parallelism: 4, limitKiBps: 8192 });
  const files = [f.task(), f.task(f.center, 'runtime.provision', 'B')];
  const tasks = files.map(file => transferFor(file.op.controller.signal));
  const sample = observeBudget(f.center.bandwidth, ...tasks);
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const pending = files.map(file => file.start({ retryDelayMs: 350 }));
  const settled = Promise.allSettled(pending);
  let timer, immediate;
  try {
    if (pause) await waitFor(() => tasks.every(task => task.bytes > 4 * MiB));
    const before = sample();
    delay.enable();
    const start = performance.now();
    const initial = tasks.map(task => task.bytes);
    if (pause) timer = setTimeout(() => {
      immediate = setImmediate(() => {
        // Model a JS timer due before the next native histogram tick.
        // Their actual order on wakeup is platform dependent.
        setTimeout(() => {}, 1);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5106);
      });
    }, 2736);
    await sleep(pause ? 4900 : 800);
    const elapsed = performance.now() - start;
    delay.disable();
    const after = sample();
    const written = tasks.map((task, i) => task.bytes - initial[i]);
    const granted = after.bytes - before.bytes;
    assert.ok(granted <= (after.at - before.at + 75) * 8 * MiB / 1000 + 1);
    await f.center.configure({ limitKiBps: 0 });
    const completed = await Promise.all(pending);
    assert.ok(completed.every(result => result.hashes.sha256 === f.sha256));
    assert.ok(completed.every(result => result.attempts === (mode === 'retry' ? 2 : 1)));
    assert.deepEqual(await f.leftovers(), []);
    t.diagnostic(JSON.stringify({ mode, elapsedMs: Math.round(elapsed), written, granted,
      requests: f.requests.length, attempts: completed.map(result => result.attempts),
      loopMaxMs: Math.round(delay.max / 1e6), loopSamples: delay.count, longBudgetGaps: after.gaps }));
  } finally {
    clearTimeout(timer);
    clearImmediate(immediate);
    delay.disable();
    for (const file of files) file.op.controller.abort();
    await settled;
  }
});
