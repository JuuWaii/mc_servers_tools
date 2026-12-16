// Manual comparison, Node 22.23.4, from the repository root:
// node tests/sources/node/range-weight-benchmark.mjs --baseline
// node tests/sources/node/range-weight-benchmark.mjs --before-opening duo24 flip24
// node tests/sources/node/range-weight-benchmark.mjs
// Compare the first measured loan with and without reversal recovery:
// node tests/sources/node/range-weight-benchmark.mjs --opening-baseline crawl24 repeat24
// node tests/sources/node/range-weight-benchmark.mjs crawl24 repeat24
// Compare a final short handoff, with and without changes in source speed:
// node tests/sources/node/range-weight-benchmark.mjs --tail-baseline duo24 jitter24 flip24 late24 shared24 even24
// node tests/sources/node/range-weight-benchmark.mjs duo24 jitter24 flip24 late24 shared24 even24
// Optionally append case names. Uses only synthetic files and loopback HTTP.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import test from 'node:test';

const args = process.argv.slice(2);
const baselines = new Map([
  ['--baseline', '561947461f8bdf5409b53819813072a922875cfb'],
  ['--before-opening', 'd3a4969f9c7315f3adba6bfe0cc631c5d5779eae'],
  ['--opening-baseline', '559a0dfbd6d74b976d79649c01bdb131aec1db3c'],
  ['--tail-baseline', '4290f2af20a31b5475679fc2624082d08b1ccbe1'],
]);
const baseline = baselines.get(args[0]);
const before = Boolean(baseline);
if (before) {
  args.shift();
  // Compare just the planner and its caller on the same fixture and runtime.
  // Load the exact frozen sources in memory, without switching checkouts.
  const originals = new Map(['range-balance', 'range-transfer'].map(name => {
    const path = 'backend/sources/' + name + '.mjs';
    return [new URL('../../../' + path, import.meta.url).href,
      execFileSync('git', ['show', baseline + ':' + path], { encoding: 'utf8' })];
  }));
  registerHooks({ load(url, context, next) {
    return originals.has(url) ? { shortCircuit: true, format: 'module', source: originals.get(url) } : next(url, context);
  } });
}

const { fixture, MiB, observeRates } = await import('../transfer-fixture.mjs');
// Size (MiB), lanes, first socket block (KiB), its interval (ms), other
// sockets' interval per 64 KiB. Timers and backpressure affect actual rates.
const cases = {
  pair: [32, 2, 32, 100, 16],
  four: [48, 4, 32, 100, 16],
  waves: [96, 4, 16, 100, 8],
  trickle: [32, 4, 8, 167, 16],
  moderate: [24, 2, 32, 64, 32],
  wide: [64, 4, 32, 64, 16],
  uniform: [24, 4, 64, 16, 16],
  reversal: [32, 2, 32, 100, 16],
  // Include one incomplete chunk to test both rebalancing and exact length.
  duo24: [24, 2, 16, 44, 14, 131],
  quad48: [48, 4, 16, 57, 14, 131],
  flip24: [24, 2, 16, 44, 14, 131],
  crawl24: [24, 2, 16, 44, 14],
  repeat24: [24, 2, 16, 44, 14],
  jitter24: [24, 2, 16, 44, 14, 131],
  duo28: [28, 2, 24, 75, 24],
  late24: [24, 2, 16, 44, 14, 131],
  lateCrawl24: [24, 2, 16, 44, 14, 131],
  shared24: [24, 2, 64, 38, 38],
  even24: [24, 2, 64, 14, 14],
  recover24: [24, 2, 16, 38, 14, 131],
};
for (const name of args.length ? args : Object.keys(cases)) {
  const [size, parallelism, block, firstDelay, fastDelay, suffix = 0] = cases[name];
  test(name, async t => {
    const f = await fixture(t, { size: size * MiB + suffix, policy: index => {
      if (!index && name === 'jitter24') return { chunkBytes: block * 1024, mapChunk(chunk, offset) {
        this.delay = [70, 17, 25, 64][offset / (block * 1024) % 4];
        return chunk;
      } };
      if (!index && name === 'recover24') return { chunkBytes: block * 1024, delay: firstDelay, mapChunk(chunk, offset) {
        if (offset >= 3 * MiB) this.delay = 2;
        return chunk;
      } };
      if (!index) return { chunkBytes: block * 1024, delay: firstDelay };
      // Lose the fast route on the first loan, either once or permanently.
      if ((name === 'crawl24' && index === 2) || (name === 'repeat24' && index >= 2)) {
        return { chunkBytes: 16 * 1024, delay: 120 };
      }
      // After two good measurements, the next socket unexpectedly slows.
      if (name === 'flip24' && index === 3) return { chunkBytes: 16 * 1024, delay: 63 };
      if (name === 'late24' && index === 4) return { chunkBytes: 16 * 1024, delay: 63 };
      if (name === 'lateCrawl24' && index === 4) return { chunkBytes: 16 * 1024, delay: 120 };
      if (name === 'reversal' && index === 3) return { chunkBytes: 32 * 1024, delay: 125 };
      return { delay: fastDelay };
    } });
    await f.center.configure({ parallelism });
    const file = f.task();
    const grants = observeRates(t, f.center, [file]);
    const start = performance.now();
    let last = 0;
    let quarter;
    const result = await file.start({ onProgress: written => {
      assert.ok(written >= last && written <= f.size);
      last = written;
      if (written >= f.size * 0.75) quarter ??= performance.now();
    } });
    assert.equal(last, f.size);
    const end = performance.now();
    const ms = Math.round(end - start);
    const lastQuarterMs = Math.round(end - quarter);
    const { receivedBytes, bytes, handoffOverlapBytes = 0, slowRestarts = 0, reassignedSegments = 0 } = file.view();
    const ranges = f.requests.map(r => +((r.end - r.start) / MiB).toFixed(3));
    t.diagnostic(JSON.stringify({ name, version: before ? baseline.slice(0, 12) : 'current',
      size, suffix, parallelism, ms, lastQuarterMs, reassignedSegments, peak: f.peak(), ranges, slowRestarts, extra: receivedBytes - f.size,
      ...(!before && { handoffOverlapBytes }) }));
    // In this fixture there is no previous progress, pause or failed request.
    // Don't infer an overlap from the total in a real download.
    if (!before && !slowRestarts) assert.equal(handoffOverlapBytes, receivedBytes - f.size);
    assert.equal(bytes, f.size);
    assert.equal(result.hashes.sha256, f.sha256);
    assert.equal(result.attempts, 1);
    assert.equal(grants.counts()[0], receivedBytes);
    assert.ok(f.sent() >= receivedBytes && receivedBytes >= bytes);
    assert.ok(f.peak() <= parallelism && slowRestarts <= 1);
    const initial = parallelism * Math.ceil(f.size / (16 * MiB * parallelism));
    if (!before && suffix) assert.equal(reassignedSegments, ranges.length - initial - slowRestarts);
    assert.ok(ranges.length <= initial + 4 + slowRestarts);
    if (name === 'uniform') assert.equal(ranges.length, initial);
    assert.deepEqual(await f.leftovers(), []);
  });
}
