import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { Bandwidth } from '../../../backend/sources/bandwidth.mjs';

const KiB = 1024;
const block = 64 * KiB;
const rate = 8192 * KiB / 1000;

function setup(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const limiter = new Bandwidth();
  limiter.setLimit(8192);
  const advance = ms => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  return { limiter, advance, clock: () => now };
}

test('two four-lane downloads with 54 ms write completions retain full blocks and a bounded shared rate', async t => {
  const { limiter, advance, clock } = setup(t);
  const files = [{}, {}];
  const lanes = Array(8).fill(0);
  const controller = new AbortController();
  let written = 0, grants = 0, peak = 0, burst = 0, last = 0;
  function request(i, remaining) {
    const pending = limiter.take(files[i % 2], remaining, controller.signal);
    Promise.resolve(pending).then(n => {
      grants++;
      lanes[i] += n;
      burst = Math.max(0, burst - (clock() - last) * rate) + n;
      peak = Math.max(peak, burst);
      last = clock();
      // Each real grant incurs a write before this lane can ask again.
      setTimeout(() => {
        written += n;
        request(i, remaining === n ? block : remaining - n);
      }, 54);
    }, () => {});
  }
  for (let i = 0; i < lanes.length; i++) request(i, block);
  for (let i = 0; i < 3000; i++) {
    advance(1);
    await Promise.resolve();
  }
  controller.abort();
  const total = lanes.reduce((a, b) => a + b, 0);
  assert.ok(peak <= Math.ceil(75 * rate));
  assert.ok(total <= rate * clock());
  assert.ok(written > 0.90 * rate * clock(), String(written));
  assert.equal(grants * block, total);
  assert.ok(Math.max(...lanes) - Math.min(...lanes) <= block);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('idle time and delayed spending cannot combine two bursts, even across an event-loop stall', async t => {
  const { limiter, advance } = setup(t);
  const file = {};
  const other = {};
  const { signal } = new AbortController();
  advance(10_000);
  const tiny = limiter.take(file, 1, signal);
  advance(1);
  assert.equal(await tiny, 1);
  advance(14);
  const late = limiter.take(file, 1024 * KiB, signal);
  assert.equal(typeof late, 'number');
  assert.ok(late <= Math.floor(75 * rate));
  let grant = 0;
  const waiting = Promise.resolve(limiter.take(other, block, signal)).then(n => { grant = n; });
  advance(2);
  await Promise.resolve();
  assert.equal(grant, 0);
  advance(16);
  await waiting;
  assert.equal(grant, block);
  assert.ok(late + grant <= Math.ceil((75 + 18) * rate));
  const stalled = limiter.take(file, 1024 * KiB, signal);
  advance(400);
  assert.ok(await stalled <= Math.floor(75 * rate));
});

test('partial group distribution survives cancellation, a switch to 1 KiB/s and removing the cap', async t => {
  const { limiter, advance } = setup(t);
  const files = [{}, {}];
  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const reads = controllers.map(({ signal }, i) => limiter.take(files[i % 2], block, signal));
  advance(16);
  assert.deepEqual(await Promise.all(reads.slice(0, 2)), [block, block]);
  const aborted = assert.rejects(reads[3], { name: 'AbortError' });
  controllers[3].abort();
  await aborted;
  limiter.setLimit(1);
  advance(50);
  const small = await Promise.all([reads[2], ...reads.slice(4)]);
  assert.ok(small.every(n => n > 0));
  assert.equal(small.reduce((a, b) => a + b), 51);
  const last = limiter.take(files[0], block, controllers[0].signal);
  limiter.setLimit(0);
  assert.equal(await last, block);
  assert.ok(controllers.every(({ signal }) => !getEventListeners(signal, 'abort').length));
});

// One read per stream, then one write per grant as in fileBody(). Timer
// callbacks run before same-tick write completions. No stalls or sleep on
// the host machine, and no new take() until the preceding write finishes.
async function simulate(t, { cap = 4096, sizes = [[64]], width = [4, 1], write = 1, step = () => 1, preferred }) {
  const { limiter, advance, clock } = setup(t);
  const target = cap * KiB / 1000;
  limiter.setLimit(cap);
  const files = width.map(() => ({}));
  if (preferred !== undefined) limiter.prefer(files[preferred]);
  const lanes = width.flatMap((count, index) => Array.from({ length: count }, () => ({
    file: files[index], sizes: sizes[index] ?? sizes[0], chunk: 0, remaining: 0, written: 0,
  })));
  const controller = new AbortController();
  let last = 0, burst = 0, peak = 0, granted = 0;
  let unexpectedError;
  function request(lane) {
    if (!lane.remaining) lane.remaining = lane.sizes[lane.chunk++ % lane.sizes.length] * KiB;
    const count = limiter.take(lane.file, lane.remaining, controller.signal);
    function receive(n) {
      burst = Math.max(0, burst - (clock() - last) * target) + n;
      peak = Math.max(peak, burst);
      last = clock();
      granted += n;
      lane.remaining -= n;
      lane.busy = n;
      lane.due = clock() + write;
    }
    if (typeof count === 'number') receive(count);
    else count.then(receive, error => {
      if (error !== controller.signal.reason) unexpectedError = error;
    });
  }
  lanes.forEach(request);
  while (clock() < 3000) {
    advance(Math.min(3000 - clock(), step(clock())));
    await Promise.resolve();
    for (const lane of lanes) {
      if (lane.due <= clock()) {
        lane.written += lane.busy;
        lane.due = undefined;
        request(lane);
      }
    }
    // A returning writer can settle a queued pair in this same turn.
    await Promise.resolve();
  }
  controller.abort();
  await Promise.resolve();
  assert.equal(unexpectedError, undefined);
  for (const file of files) limiter.release(file);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.ok(peak <= Math.ceil(75 * target));
  assert.ok(granted <= target * clock());
  const rates = files.map(file => lanes.reduce((n, lane) => n + (lane.file === file ? lane.written : 0), 0) / 3 / KiB);
  const total = rates.reduce((sum, rate) => sum + rate, 0);
  t.diagnostic(JSON.stringify({ cap, totalKiBps: Math.round(total), files: rates.map(Math.round),
    grantedKiBps: Math.round(granted / 3 / KiB), peakMs: +(peak / target).toFixed(2) }));
  assert.ok(total <= cap);
  if (preferred !== undefined) {
    assert.ok(lanes.every(lane => lane.written > 0));
    assert.ok(Math.abs(rates[preferred] / total - 0.75) < 0.03);
    return total;
  }
  const equalShare = total / files.length;
  assert.ok(rates.every(n => n > equalShare * 0.8 && n < equalShare * 1.2));
  return total;
}

for (const [size, turn] of [[64, 50], [16, 14]]) {
  test(`two four-lane files sustain a shared 8 MiB/s with ${size} KiB writes batched every ${turn} ms`, async t => {
    // Each stream can finish just one write per turn. Together they can
    // sustain the cap, but cannot afford another turn for an overdue timer.
    const total = await simulate(t, { cap: 8192, width: [4, 4], sizes: [[size]], step: () => turn });
    assert.ok(total > 8192 * 0.9);
  });
}

test('late grants still require both multi-lane queues and spend the shared burst only once', async t => {
  const { limiter, advance } = setup(t);
  const files = [{}, {}];
  const controller = new AbortController();
  const { signal } = controller;
  const grants = [0, 0];
  const ask = (index, token = signal) => Promise.resolve(limiter.take(files[index], block, token))
    .then(n => { grants[index] += n; });
  advance(390);
  const first = Array.from({ length: 4 }, () => ask(0));
  const canceled = new AbortController();
  const gone = assert.rejects(ask(1, canceled.signal), { name: 'AbortError' });
  canceled.abort();
  await gone;
  first.push(ask(1));
  await Promise.resolve();
  assert.deepEqual(grants, [0, 0]);
  first.push(ask(1), ask(1), ask(1));
  await Promise.resolve();
  assert.deepEqual(grants, [4 * block, 4 * block]);
  const queued = [ask(0), ask(1)];
  advance(1);
  await Promise.resolve();
  assert.deepEqual(grants, [4 * block, 4 * block]);
  limiter.setLimit(1);
  advance(50);
  await Promise.all([...first, ...queued]);
  assert.equal(grants[0] + grants[1], 8 * block + 51);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

// Advance over 60 ms at each 120 ms boundary. Several scheduling windows
// are late, but the two writers could consume far more than the shared cap.
const jitter = now => now % 120 === 119 ? 61 : 1;
const mixed = [[64, 37, 27, 64, 64, 16, 16, 32], [64, 64, 48, 16, 64, 4, 60, 64]];
for (const [cap, width, preferred, options] of [
  [1, [4, 4], 1, {}],
  [1024, [1, 4], 0, {}],
  // Every timer misses the carry window. Even here a quarter of the
  // 75 ms burst is less than a single block at this cap.
  [2560, [4, 4], 0, { step: () => 80 }],
  [4096, [4, 1], 1, { step: jitter, sizes: mixed }],
  [8192, [4, 1], 0, { step: jitter, sizes: mixed }],
]) {
  test('weighted shares at ' + cap + ' KiB/s count files, not lanes, without starving a writer', async t => {
    const total = await simulate(t, { cap, width, preferred, ...options });
    assert.ok(total > cap * (cap === 2560 ? 0.8 : 0.9));
  });
}

test('unused preferred credit stays in the same bucket and a released preference cannot hold back a peer', async t => {
  const { limiter, advance } = setup(t);
  limiter.setLimit(1000); // one KiB per millisecond
  const { signal } = new AbortController();
  const a = {}, b = {};
  limiter.prefer(a);
  const tiny = limiter.take(a, KiB, signal);
  const other = limiter.take(b, block, signal);
  advance(50);
  assert.deepEqual(await Promise.all([tiny, other]), [KiB, 12800]);
  // A is idle. B can spend the remaining credit, at most a 75 ms burst.
  const part = limiter.take(b, 2 * block, signal);
  advance(50);
  assert.equal(await part, 75 * KiB);
  const first = limiter.take(a, block, signal);
  const second = limiter.take(b, block, signal);
  // No new credit minted by replacing, withdrawing or reassigning.
  for (let i = 0; i < 100; i++) limiter.prefer(i % 2 ? a : b);
  limiter.release(a);
  advance(50);
  assert.deepEqual(await Promise.all([first, second]), [25600, 25600]);
});

for (const [name, options] of [
  ['4+1 full blocks with periodic stalls', { step: jitter }],
  ['4+1 uneven blocks with periodic stalls', { step: jitter, sizes: mixed }],
  ['4+1 late single writer', { step: () => 24 }],
  ['4+1 sustained slow writes', { write: 30 }],
  ['two single-stream pack files', { step: jitter, width: [1, 1] }],
  ['four single-stream pack files', { step: jitter, width: [1, 1, 1, 1] }],
]) {
  test(name + ' share 4 MiB/s without combining bursts', async t => {
    assert.ok(await simulate(t, options) > 4096 * 0.9);
  });
}

test('four small files progress even when four whole blocks exceed the burst ceiling', async t => {
  const { limiter, advance } = setup(t);
  limiter.setLimit(2560);
  const controller = new AbortController();
  const granted = [0, 0, 0, 0];
  const files = granted.map(() => ({}));
  const reads = files.map((file, index) => Promise.resolve(limiter.take(file, block, controller.signal))
    .then(n => { granted[index] = n; }, error => assert.equal(error, controller.signal.reason)));
  for (let i = 0; i < 5; i++) {
    advance(50);
    await Promise.resolve();
  }
  controller.abort();
  await Promise.all(reads);
  assert.deepEqual(granted, [block / 2, block / 2, block / 2, block / 2]);
});

test('a writer that goes idle cannot retain a missing file share indefinitely', async t => {
  const { limiter, advance } = setup(t);
  limiter.setLimit(4096);
  const { signal } = new AbortController();
  const active = {}, idle = {};
  const first = limiter.take(active, block, signal);
  const pending = limiter.take(active, 8 * block, signal);
  const other = limiter.take(idle, block, signal);
  advance(32);
  assert.deepEqual(await Promise.all([first, other]), [block, block]);
  advance(32);
  const next = await pending;
  const last = limiter.take(active, 8 * block, signal);
  advance(32);
  assert.ok(await last >= 2 * block);
  assert.ok(next >= block);
});

test('releasing a completed pack file immediately returns its share to the waiting transfer', async t => {
  const { limiter, advance } = setup(t);
  limiter.setLimit(4096);
  const { signal } = new AbortController();
  const active = {}, finished = {};
  const first = limiter.take(active, block, signal);
  const backlog = limiter.take(active, 8 * block, signal);
  const last = limiter.take(finished, block, signal);
  advance(32);
  assert.deepEqual(await Promise.all([first, last]), [block, block]);
  limiter.release(finished);
  advance(32);
  assert.ok(await backlog >= 2 * block);
  limiter.release(active);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});
