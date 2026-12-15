import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { lendTail, SlowTail } from '../../../backend/sources/range-balance.mjs';
import { data, fixture, MiB, waitFor } from '../transfer-fixture.mjs';

const KiB = 1024;
const origin = 'https://piston-data.mojang.com';
const validator = '"release1"';

// One completed, guarded response. Independent starts and a nonzero file
// offset ensure setup time counts but an existing prefix does not.
function opening({ lanes = 2, from = 12 * MiB, mid = 1500, half = 6 * MiB,
  duration = 3000, now = 4500, first = {}, change = {}, donor = {}, observe = true } = {}) {
  const monitor = new SlowTail(0, 0, lanes);
  const end = 24 * MiB;
  const owner = { origin, validator, opened: 0, from: 0, part: { next: MiB, end: 12 * MiB }, wireEnd: 12 * MiB, ...donor };
  const peer = { origin, validator, from, since: 0, opened: 0, wireEnd: end, part: { next: from + half, end }, ...first };
  if (observe) monitor.observePair(mid, new Set([owner, peer]));
  peer.part.next = end;
  monitor.completed(duration, { ...peer, ...change });
  assert.equal(monitor.helperRate(now, owner), 0, 'this is not two completed responses');
  return monitor.openingRate(now, owner);
}

test('opening estimate requires two sustained sections of one recent, complete, matching response', () => {
  assert.equal(opening(), 4 * MiB);
  assert.equal(opening({ duration: 3500 }), 3 * MiB);
  for (const options of [
    { observe: false }, { lanes: 4 }, { lanes: 1 }, { first: { writing: true } }, { first: { buffered: 1 } },
    { mid: 800 }, { duration: 2300 }, { duration: 4500 }, { first: { since: -1000 } },
    { from: 21 * MiB, half: 1.5 * MiB }, { half: 5 * MiB }, { now: 25_000 }, { now: 2000 },
    { change: { wireEnd: 24 * MiB + 1 } }, { change: { retired: true } }, { first: { validator: null } },
    { donor: { origin: 'https://other.invalid' } }, { donor: { validator: '"changed"' } }, { donor: { opened: 2000 } },
  ]) assert.equal(opening(options), 0, JSON.stringify(options));
});

function loan({ rate = 4 * MiB, gap = 10 * MiB, cursor = 1.5 * MiB, delta = 400 * KiB, donor = {} } = {}) {
  const part = { start: 0, next: cursor - delta, end: cursor + gap };
  const lease = { part, origin, validator, stream: {}, from: 0, observing: true, opened: 0, localMs: 0 };
  const parts = [part];
  assert.deepEqual(lendTail(parts, lease, 1, 3250), []);
  part.next = cursor;
  Object.assign(lease, donor);
  const assigned = lendTail(parts, lease, 1, 4500, 0, rate);
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].start, part.end);
  assert.equal(assigned[0].end, cursor + gap);
  assert.equal(part.next, cursor);
  assert.ok(part.end - cursor >= Math.ceil(gap / 2), 'a replacement can be slower than the observed peer');
  return part.end - cursor;
}

test('a larger first loan leaves room for the following idle window, including a smaller or slower pair', () => {
  assert.equal(loan({ gap: 11 * MiB }), 5.5 * MiB);
  const cautious = loan({ gap: 11 * MiB, rate: 2.5 * MiB });
  assert.ok(cautious > 5.5 * MiB && cautious < loan({ gap: 11 * MiB, rate: 0 }));
  const reserve = loan({ gap: 9 * MiB, rate: 3 * MiB });
  assert.ok(reserve > 4.5 * MiB && reserve < 6.3 * MiB);
  assert.ok(reserve - (4.5 / 3 + 2) * MiB / 3 >= 4 * MiB);
  for (const options of [
    { gap: 6 * MiB }, { gap: 12 * MiB }, { delta: MiB }, { cursor: 4 * MiB }, { rate: 1.9 * MiB },
    { rate: 2 * MiB }, // 6x but too little time saved after the smaller second loan
    { cursor: 576 * KiB, delta: 160 * KiB }, // trickle, leave ordinary rescue intact
    { cursor: 896 * KiB }, { cursor: 2.25 * MiB }, // donor accelerating or a transient dip
    { donor: { busySince: 4470 } }, { donor: { localMs: 380 } }, { donor: { buffered: 1 } },
    { donor: { stream: { readableLength: 1 } } }, { donor: { stream: { complete: true } } },
  ]) assert.equal(loan(options), loan({ ...options, rate: 0 }), JSON.stringify(options));
});

// Feed a 12 + 12 MiB opening pair with virtual time. Subsequent loans
// use loopback HTTP, actual If-Range, positional writes and final hashes.
async function firstLoan(t, { reset, policy, manualLoan = false, untagged = false } = {}) {
  const f = await fixture(t, { size: 24 * MiB, policy });
  const job = f.task();
  let now = 0;
  const lanes = [];
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(performance, 'now', () => now);
  const tick = ms => { now += ms; t.mock.timers.tick(ms); };
  const result = job.start({ requestImpl: async (url, options) => {
    if (lanes.length === (manualLoan ? 3 : 2)) {
      const response = await f.requestImpl(url, options);
      response.stream.once('end', () => { now += 1250; });
      return response;
    }
    const start = lanes.length === 2 ? (lanes[0].next + lanes[0].end) / 2 : lanes.length * 12 * MiB;
    const end = lanes.length === 2 ? lanes[0].end : start + 12 * MiB;
    if (lanes.length) assert.equal(options.headers['if-range'], validator);
    assert.equal(options.headers.range, 'bytes=' + start + '-' + (end - 1));
    const stream = new PassThrough();
    lanes.push({ stream, next: start, end });
    const etag = untagged && lanes.length === 3 ? undefined : validator;
    return { status: 206, stream, headers: { etag, 'content-length': String(end - start),
      'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + f.size } };
  } });
  const settled = Promise.allSettled([result]);
  const feed = async (lane, bytes) => {
    const target = job.view().bytes + bytes;
    while (bytes > 0) {
      const offset = lane.next % data.length;
      const chunk = data.subarray(offset, offset + bytes);
      lane.stream.write(chunk);
      lane.next += chunk.length;
      bytes -= chunk.length;
    }
    if (lane.next === lane.end) lane.stream.end();
    await waitFor(() => job.view().bytes === target);
  };
  const idle = helpers => waitFor(() => job.view().connections === 1 && f.requests.length === helpers);
  t.after(async () => { job.op.controller.abort(); await settled; });
  await waitFor(() => lanes.length === 2);
  const [slow, fast] = lanes;
  await feed(slow, MiB / 2);
  await feed(fast, 6 * MiB);
  tick(1500);
  if (reset === 'lanes') {
    await f.center.configure({ parallelism: 1 });
    await f.center.configure({ parallelism: 2 });
  }
  if (reset === 'limit') {
    await f.center.configure({ limitKiBps: 256 });
    await f.center.configure({ limitKiBps: 0 });
  }
  await feed(slow, MiB / 2);
  tick(1500);
  await feed(fast, 6 * MiB);
  await idle(0);
  tick(250);
  await feed(slow, 448 * KiB);
  tick(1250);
  if (manualLoan) await waitFor(() => lanes.length === 3);
  return { f, job, result, feed, tick, idle, slow, loan: lanes[2] };
}

for (const reset of ['none', 'lanes', 'limit']) {
  test('two initial sections shorten the tail without another GET / ' + reset, async t => {
    const { f, job, result, feed, tick, idle, slow } = await firstLoan(t, { reset });
    await idle(1);
    const ordinary = slow.end - Math.floor((slow.end - slow.next) * 0.3);
    const cut = f.requests[0].start;
    assert.equal(cut, reset === 'none' ? (slow.end + slow.next) / 2 : ordinary);
    assert.equal(f.requests[0].end, slow.end);
    await feed(slow, 448 * KiB);
    tick(250);
    await feed(slow, 448 * KiB);
    tick(1250);
    await idle(2);
    const last = f.requests[1];
    assert.equal(last.end, cut);
    assert.ok(f.requests.every(request => request.guard === validator));
    if (reset === 'none') {
      assert.equal(cut - last.start, 2 * MiB);
      assert.ok(last.start + 768 * KiB < slow.next + (ordinary - slow.next) / 2);
    }
    await feed(slow, last.start - slow.next);
    const completed = await result;
    assert.equal(completed.hashes.sha256, f.sha256);
    assert.equal(completed.attempts, 1);
    assert.equal(job.view().receivedBytes, f.size);
    assert.equal(job.view().reassignedSegments, 2);
    assert.equal(job.view().slowRestarts, undefined);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(await f.leftovers(), []);
  });
}

// A 4 MiB/s peer finishes first, but its replacement takes only 128 KiB/s.
// The donor still finishes its cut at ~340 KiB/s. The last hole is too
// small for another split and the donor alone isn't a fast reference.
for (const change of ['none', 'rebound', 'modest', 'cap', 'stale', 'untagged', 'ignore', 'throttle']) {
  test('a slow first helper must outlast both windows and the donor / ' + change, async t => {
    const policy = i => {
      if (i === 0 && change === 'ignore') return { full: true };
      if (i === 0 && change === 'throttle') return { status: 503 };
      return {};
    };
    const { f, job, result, slow, loan, feed, tick, idle } = await firstLoan(t, {
      manualLoan: true, untagged: change === 'untagged', policy,
    });
    const cut = loan.next;
    await feed(slow, 3 * MiB);
    await feed(loan, 1.5 * MiB);
    tick(change === 'stale' ? 14_000 : 9500);
    tick(250);
    for (let i = 1; i <= 6; i++) {
      await feed(loan, (change === 'modest' ? 232 : 160) * KiB);
      if (i === 4) {
        assert.equal(job.view().connections, 2);
        assert.equal(loan.stream.destroyed, false);
        if (change === 'cap') {
          await f.center.configure({ limitKiBps: 512 });
          await f.center.configure({ limitKiBps: 0 });
        }
      }
      if (i === 5) {
        await feed(slow, cut - slow.next);
        await idle(0);
        if (change === 'rebound') await feed(loan, MiB);
      }
      tick(1250);
    }
    const restart = ['none', 'ignore', 'throttle'].includes(change);
    if (!restart) {
      assert.equal(loan.stream.destroyed, false);
      await feed(loan, loan.end - loan.next);
    }
    const done = await result;
    assert.equal(done.hashes.sha256, f.sha256);
    assert.equal(done.attempts, change === 'throttle' ? 2 : 1);
    const missing = loan.end - loan.next;
    assert.equal(job.view().receivedBytes, change === 'ignore' ? 2 * f.size - missing : f.size);
    assert.equal(job.view().reassignedSegments, 1);
    if (restart) {
      assert.equal(job.view().slowRestarts, 1);
      assert.equal(f.requests.length, change === 'throttle' ? 2 : 1);
      for (const request of f.requests) {
        assert.equal(request.guard, validator);
        assert.equal(request.range, 'bytes=' + loan.next + '-' + (loan.end - 1));
      }
      assert.equal(f.sent(), change === 'ignore' ? f.size : missing);
    } else {
      assert.equal(job.view().slowRestarts, undefined);
      assert.equal(f.requests.length, 0);
    }
    assert.deepEqual(await f.leftovers(), []);
  });
}

for (const fault of ['ignore', 'cut', 429, 503]) {
  test('first measured handoff preserves exact traffic and retry rules / ' + fault, async t => {
    const policy = i => {
      if (i) return {};
      if (fault === 'ignore') return { full: true };
      if (fault === 'cut') return { cut: MiB / 2, delay: 5 };
      return { status: fault, after: '1' };
    };
    const { f, job, result, slow } = await firstLoan(t, { policy });
    const cut = (slow.end + slow.next) / 2;
    if (typeof fault === 'number') {
      await waitFor(() => job.view().retryInMs > 0);
      assert.equal(job.view().retryReason, fault === 429 ? 'rate-limit' : 'unavailable');
      assert.equal(f.requests.length, 1);
    }
    const done = await result;
    assert.equal(done.hashes.sha256, f.sha256);
    assert.equal(done.attempts, 2);
    assert.equal(job.view().reassignedSegments, 1);
    assert.equal(job.view().slowRestarts, undefined);
    assert.equal(f.requests[0].range, 'bytes=' + cut + '-' + (slow.end - 1));
    assert.equal(f.requests[0].guard, validator);
    const retries = f.requests.slice(1);
    if (fault === 'ignore') {
      assert.equal(job.view().fallback, 'range');
      assert.deepEqual(retries.map(r => r.range), [undefined]);
      assert.equal(job.view().receivedBytes, f.size + slow.next + 12 * MiB);
    } else {
      assert.equal(job.view().receivedBytes, f.size);
      assert.ok(retries.every(r => r.guard === validator));
      const spans = retries.map(r => [r.start, r.end]).sort((a, b) => a[0] - b[0]);
      if (fault === 'cut') {
        assert.deepEqual(spans, [[slow.next, cut], [cut + MiB / 2, slow.end]]);
      } else {
        assert.equal(job.view().fallback, 'limit');
        assert.deepEqual(spans, [[slow.next, slow.end]]);
      }
    }
    assert.deepEqual(await f.leftovers(), []);
  });
}
