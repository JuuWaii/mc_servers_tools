// Manual, sequential, no network: node tests/sources/node/range-verification-benchmark.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

// Compare just the buffer size in the real read loop. No runtime tuning flag.
const http = new URL('../../../backend/sources/http.mjs', import.meta.url);
const source = await readFile(http, 'utf8');
const allocation = 'Buffer.allocUnsafe(64 * 1024)';
assert.equal(source.split(allocation).length, 2);
const sizes = [64, 128, 256];
const variants = new Map(sizes.map(kib => [http.href + '?kib=' + kib,
  source.replace(allocation, 'Buffer.allocUnsafe(' + kib + ' * 1024)')]));
const hooks = registerHooks({ load(url, context, next) {
  return variants.has(url) ? { shortCircuit: true, format: 'module', source: variants.get(url) } : next(url, context);
} });
const hashers = new Map();
for (const kib of sizes) hashers.set(kib, (await import(http.href + '?kib=' + kib)).hashPrefix);
hooks.deregister();

const root = await mkdtemp(join(tmpdir(), 'blockisle-verify-'));
const round = ms => Number(ms.toFixed(3));
const hashes = () => ['sha512', 'sha256', 'sha1', 'md5'].map(name => createHash(name));
const digest = list => list.map(hash => hash.digest('hex'));
const delay = monitorEventLoopDelay({ resolution: 1 });
try {
  const file = await open(join(root, 'sample'), 'wx+', 0o600);
  try {
    const block = Buffer.alloc(1024 ** 2);
    const expected = hashes();
    for (let i = 0; i < 128; i++) {
      block.fill(i);
      await file.writeFile(block);
      for (const hash of expected) hash.update(block);
    }
    await file.sync();
    const stat = await file.stat();
    assert.equal(stat.size, 128 * block.length);
    const reference = digest(expected);
    delay.enable();
    // Rotate order on the same warm file and check all four digests every time.
    for (let i = 0; i < 3; i++) for (let j = 0; j < sizes.length; j++) {
      const kib = sizes[(i + j) % sizes.length];
      const compute = hashers.get(kib);
      const digests = hashes();
      const progress = { checkedBytes: 0 };
      await sleep(3);
      delay.reset();
      const start = performance.now();
      await compute(file, stat, digests, undefined, progress);
      const elapsedMs = round(performance.now() - start);
      assert.equal(progress.checkedBytes, stat.size);
      assert.deepEqual(digest(digests), reference);
      await sleep(2);
      const loopP99Ms = round(delay.percentile(99) / 1e6);
      const loopMaxMs = round(delay.max / 1e6);

      const stop = new AbortController();
      const partial = { checkedBytes: 0 };
      let aborted, settled;
      const due = performance.now() + 50;
      const timer = setTimeout(() => {
        aborted = performance.now();
        stop.abort();
      }, 50);
      try {
        await assert.rejects(compute(file, stat, hashes(), stop.signal, partial)
          .finally(() => { settled = performance.now(); }), { code: 'CANCELED' });
      } finally { clearTimeout(timer); }
      assert.ok(partial.checkedBytes > 0 && partial.checkedBytes < stat.size);
      console.log(JSON.stringify({ kib, elapsedMs, loopP99Ms, loopMaxMs,
        timerLagMs: round(aborted - due), abortToRejectMs: round(settled - aborted) }));
    }
  } finally {
    delay.disable();
    await file.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
