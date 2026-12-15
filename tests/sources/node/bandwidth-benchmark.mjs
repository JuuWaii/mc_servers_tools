// Run explicitly with node tests/sources/node/bandwidth-benchmark.mjs [case ...].
// Delay the source, positioned writes or loop turns in this process only.
// Both caps use the same fixture, payload and middle 40 MiB of actual writes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { open } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { transferFor } from '../../../backend/sources/transfer-center.mjs';
import { fixture, MiB } from '../transfer-fixture.mjs';

const cases = {
  steady: {},
  disk: { writeMs: 54 },
  jitter: { stallMs: 90, intervalMs: 225, delay: 8 },
  coalesced: { turnMs: 49 },
  upstream: { delay: 90 },
};
const block = new Int32Array(new SharedArrayBuffer(4));

for (const name of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(cases)) {
  const mode = cases[name];
  assert.ok(mode, 'unknown benchmark case');
  for (const cap of [0, 8]) test(name + ' cap=' + cap, { timeout: 60_000 }, async t => {
    const f = await fixture(t, { size: 32 * MiB, delay: mode.delay });
    await f.center.configure({ parallelism: 4, limitKiBps: cap * 1024 });
    const files = [f.task(), f.task(f.center, 'runtime.provision', 'B')];
    const tasks = files.map(file => transferFor(file.op.controller.signal));
    const handle = await open(import.meta.filename, 'r');
    const proto = Object.getPrototypeOf(handle);
    await handle.close();
    const write = proto.write;
    let writes = 0;
    proto.write = async function (...args) {
      if (typeof args[3] === 'number') {
        if (mode.writeMs) await sleep(mode.writeMs);
        writes++;
      }
      return write.apply(this, args);
    };
    const delays = monitorEventLoopDelay({ resolution: 10 });
    const stall = mode.stallMs ? setInterval(() => Atomics.wait(block, 0, 0, mode.stallMs), mode.intervalMs) : null;
    // Batch due timers and I/O callbacks into the same turns. Sleep rather
    // than spin, and only during the measured part of this loopback run.
    let turn;
    function batchCallbacks() {
      Atomics.wait(block, 0, 0, mode.turnMs);
      turn = setImmediate(batchCallbacks);
    }
    const snapshot = () => ({ time: performance.now(), bytes: tasks.map(t => t.bytes),
      sent: f.sent(), writes, cpu: process.cpuUsage(), rss: process.memoryUsage.rss() });
    let from, to, peak = 0;
    for (const task of tasks) {
      const measure = task.measure.bind(task);
      task.measure = (...args) => {
        measure(...args);
        const bytes = tasks[0].bytes + tasks[1].bytes;
        if (!from && bytes >= 8 * MiB) {
          from = snapshot();
          delays.enable();
          if (mode.turnMs) turn = setImmediate(batchCallbacks);
        }
        if (!to && bytes >= 48 * MiB) {
          to = snapshot();
          delays.disable();
          clearInterval(stall);
          clearImmediate(turn);
          f.center.bandwidth.setLimit(0);
        }
        if (from && !to && writes % 16 === 0) peak = Math.max(peak, process.memoryUsage.rss());
      };
    }
    const pending = files.map(file => file.start());
    try {
      const results = await Promise.all(pending);
      for (const result of results) assert.equal(result.hashes.sha256, f.sha256);
      assert.equal(f.sent(), 2 * f.size);
      assert.equal(f.requests.length, 8);
      assert.deepEqual(await f.leftovers(), []);
      assert.ok(from && to);
      const ms = to.time - from.time;
      const rate = bytes => +(1000 * bytes / ms / MiB).toFixed(3);
      const diff = to.bytes.map((n, i) => n - from.bytes[i]);
      const total = diff[0] + diff[1];
      t.diagnostic(JSON.stringify({ name, cap, ms: Math.round(ms), files: diff.map(rate),
        total: rate(total), server: rate(to.sent - from.sent), writes: to.writes - from.writes,
        cpuPct: +((to.cpu.user + to.cpu.system - from.cpu.user - from.cpu.system) / ms / 10).toFixed(1),
        peakDelayMs: Math.round(delays.max / 1e6), rssDeltaMiB: +((Math.max(peak, to.rss) - from.rss) / MiB).toFixed(1) }));
    } finally {
      delays.disable();
      clearInterval(stall);
      clearImmediate(turn);
      for (const file of files) file.op.controller.abort();
      await Promise.allSettled(pending);
      proto.write = write;
    }
  });
}
