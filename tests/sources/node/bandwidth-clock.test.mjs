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
