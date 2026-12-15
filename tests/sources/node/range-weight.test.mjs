import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { lendTail, SlowTail } from '../../../backend/sources/range-balance.mjs';
import { data, digest, fixture, MiB, waitFor } from '../transfer-fixture.mjs';

const KiB = 1024;
const origin = 'https://piston-data.mojang.com';
const validator = '"release1"';

// Same file and idle window for both decisions. Only the evidence changes.
// The control is the legacy split, obtained by withholding peer evidence.
function compare({ slots = 1, remaining = 10 * MiB, now = 6000, opened = 0,
  first = {}, latest = {}, observed = true, busy = 0, owner = {},
  cursor = 1536 * KiB, advance = 320 * KiB, window = 1250 } = {}) {
  const monitor = new SlowTail(0, 0, slots + 1);
  for (const [at, overrides] of [[4000, first], [5000, latest]]) {
    const end = 48 * MiB;
    monitor.completed(at, { origin, validator, from: end - 8 * MiB, since: at - 2000, opened: at - 1950,
      wireEnd: end, part: { next: end, end }, ...overrides });
  }
  const split = usePeer => {
    const part = { start: 0, next: cursor - advance, end: cursor + remaining };
    const parts = [part];
    const lease = { part, origin, validator, opened, stream: {}, localMs: 0, from: 0, observing: observed, ...owner };
    assert.deepEqual(lendTail(parts, lease, slots, now - window), []);
    lease.localMs += busy;
    part.next += advance;
    const helpers = lendTail(parts, lease, slots, now, usePeer ? monitor.helperRate(now, lease) : 0);
    assert.equal(part.next, cursor);
    assert.equal(parts.length, helpers.length + 1);
    for (let i = 0; i < helpers.length; i++) {
      assert.equal(parts[i].end, helpers[i].start);
      assert.equal(helpers[i].next, helpers[i].start);
      assert.ok(helpers[i].end - helpers[i].start >= 2 * MiB);
    }
    assert.equal(parts.at(-1).end, cursor + remaining);
    return { keep: part.end - cursor, count: helpers.length };
  };
  const control = split(false), measured = split(true);
  assert.equal(measured.count, control.count);
  return { control, measured };
}

test('the slower peer sets a discounted, capped share without adding a helper or moving the cursor', () => {
  const pair = compare();
  assert.equal(pair.control.keep, 7 * MiB);
  assert.equal(pair.measured.keep, 5 * MiB);
  for (const slower of ['first', 'latest']) {
    // 2 MiB / 2 seconds against 2 MiB / 6 seconds. Include setup in
    // the slower peer cost. At 3x the helper gets 3/7 of the work.
    const { measured } = compare({ cursor: 2 * MiB,
      [slower]: { from: 46 * MiB, opened: slower === 'first' ? 3600 : 4600 } });
    assert.equal(measured.keep, Math.ceil(10 * MiB / 1.75));
  }
  const four = compare({ slots: 3, remaining: 8 * MiB });
  assert.equal(four.measured.keep, MiB / 2);
  assert.equal(four.measured.count, 3);
  const three = compare({ slots: 3, remaining: 7 * MiB + 37 });
  assert.equal(three.measured.count, 2);
  assert.equal(three.measured.keep, Math.ceil((7 * MiB + 37) / 11));
});

test('a lone helper that turns slow cannot inherit more than half the remaining interval', () => {
  for (const length of [4 * MiB, 5 * MiB + 123, 8 * MiB, 16 * MiB - 1, 40 * MiB]) {
    for (const rate of [128, 256, 512, 1024]) {
      const { measured, control } = compare({ remaining: length, cursor: 6 * rate * KiB, advance: rate * KiB * 1.25 });
      assert.ok(measured.keep >= Math.ceil(length / 2));
      assert.ok(measured.keep <= control.keep);
    }
  }
});

test('unconfirmed, stale, unrepresentative or busy samples retain the exact ordinary split', () => {
  for (const badPeer of [
    { retired: true }, { validator: null }, { validator: '"release2"' }, { origin: 'https://other.invalid' },
    { wireEnd: 49 * MiB }, { part: { next: 47 * MiB, end: 48 * MiB } },
    { from: 46 * MiB + 1 }, { since: 0, from: 46 * MiB },
  ]) {
    for (const position of ['first', 'latest']) {
      const { control, measured } = compare({ [position]: badPeer });
      assert.deepEqual(measured, control);
    }
  }
  for (const options of [
    { latest: { opened: 4900 } }, { opened: 4200, now: 8000 }, { now: 25_001 },
    { owner: { validator: null } }, { owner: { busySince: 5900 } }, { owner: { stream: { readableLength: 1 } } },
    { owner: { stream: { readableEnded: true } } }, { observed: false }, { busy: 400 },
    { window: 3500 }, { now: 2250 }, { cursor: 10 * MiB }, // too little time or only a short dip
    { cursor: 4 * MiB, advance: 2 * MiB }, // recovered in the most recent window
    { remaining: 4 * MiB - 1 }, { slots: 3, remaining: 8 * MiB, cursor: 6 * MiB, advance: 1280 * KiB },
  ]) {
    const { control, measured } = compare(options);
    assert.deepEqual(measured, control, JSON.stringify(options));
  }
});

test('a 48 KiB/s donor still qualifies for the existing slow-tail rescue after two observation windows', () => {
  const speed = 48 * KiB;
  const { measured } = compare({ slots: 3, remaining: 8 * MiB - 128 * KiB,
    cursor: 6 * speed, advance: 60 * KiB });
  assert.equal(measured.count, 2);
  assert.equal(measured.keep, 2 * MiB);
  const monitor = new SlowTail(0, 0, 4);
  monitor.completed(1000, { origin, since: 0, from: 0, part: { next: 3 * MiB, end: 3 * MiB } });
  const part = { next: speed, end: measured.keep };
  const donor = { origin, part, stream: { destroy() {} }, localMs: 0 };
  for (let tick = 0; tick <= 20; tick++) {
    part.next = speed + tick * speed / 4;
    assert.equal(monitor.observe(1000 + tick * 250, 3 * MiB + part.next, donor, 2), tick === 20);
  }
});

// Feed one slow 206 deterministically. Its peers use loopback HTTP and the
// real download, range validation, file writes, checkpoint and digest path.
// Assign known elapsed times at EOF instead of depending on host performance.
for (const change of ['none', 'limit', 'lanes', 'weak-tag', 'no-length', 'pause', 'cancel']) {
  test('two lanes: only a proven first helper can enlarge the second loan / ' + change, async t => {
    const f = await fixture(t, { size: 32 * MiB });
    const file = f.task();
    const stream = new PassThrough();
    let now = 0, cursor = 0, first = true;
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(performance, 'now', () => now);
    const tick = ms => { now += ms; t.mock.timers.tick(ms); };
    const result = file.start({ requestImpl: async (url, options) => {
      if (first) {
        first = false;
        assert.equal(options.headers.range, 'bytes=0-' + (16 * MiB - 1));
        return { status: 206, stream, headers: { etag: validator, 'content-length': String(16 * MiB),
          'content-range': 'bytes 0-' + (16 * MiB - 1) + '/' + f.size } };
      }
      const response = await f.requestImpl(url, options);
      if (f.requests.length === 2) {
        if (change === 'weak-tag') response.headers.etag = 'W/' + validator;
        if (change === 'no-length') delete response.headers['content-length'];
      }
      const duration = f.requests.length === 1 ? 4000 : 1000;
      response.stream.once('end', () => { now += duration; });
      return response;
    } });
    const settled = Promise.allSettled([result]);
    async function supply(bytes) {
      const target = file.view().bytes + bytes;
      stream.write(data.subarray(cursor, cursor + bytes));
      cursor += bytes;
      await waitFor(() => file.view().bytes === target);
    }
    const waitForIdle = count => waitFor(() => f.requests.length === count && file.view().connections === 1);
    try {
      await waitForIdle(1);
      await supply(MiB);
      tick(250);
      await supply(320 * KiB);
      tick(1250);
      await waitForIdle(2);
      const firstCut = f.requests[1].start;
      assert.equal(firstCut, 16 * MiB - Math.floor((16 * MiB - cursor) * 0.3));
      if (change === 'limit') {
        await f.center.configure({ limitKiBps: 64 });
        await f.center.configure({ limitKiBps: 0 });
      }
      if (change === 'lanes') {
        await f.center.configure({ parallelism: 1 });
        await f.center.configure({ parallelism: 2 });
      }
      await supply(256 * KiB);
      tick(250);
      await supply(320 * KiB);
      tick(1250);
      await waitForIdle(3);
      const last = f.requests[2];
      assert.equal(last.end, firstCut);
      const gap = firstCut - cursor;
      const ordinary = ['limit', 'lanes', 'weak-tag', 'no-length'].includes(change);
      assert.equal(last.start, ordinary ? firstCut - Math.floor(gap * 0.3) : cursor + Math.ceil(gap / 2));
      assert.equal(file.view().reassignedSegments, 2);
      assert.ok(f.requests.every(r => r.guard === validator));
      const left = last.start - cursor;
      assert.equal(file.view().bytes, f.size - left);
      if (change === 'cancel') {
        file.op.controller.abort();
        await assert.rejects(result, { code: 'CANCELED' });
        await assert.rejects(readFile(file.dest), { code: 'ENOENT' });
      } else {
        if (change === 'pause') {
          file.control('pause');
          await waitFor(() => file.view().pauseCheckpoint?.state === 'saved');
          assert.equal(file.view().pauseCheckpoint.bytes, f.size - left);
          file.control('resume');
        } else stream.write(data.subarray(cursor, last.start));
        const completed = await result;
        if (change === 'pause') {
          assert.equal(completed.resumedFrom, f.size - left);
          assert.equal(f.requests.length, 4);
          const resumed = f.requests.at(-1);
          assert.deepEqual([resumed.start, resumed.end, resumed.guard], [cursor, last.start, validator]);
        } else assert.equal(f.requests.length, 3);
        assert.equal(completed.attempts, 1);
        assert.equal(file.view().receivedBytes, f.size);
        assert.equal(file.view().reassignedSegments, 2);
        assert.equal(file.view().slowRestarts, undefined);
        assert.equal(digest(await readFile(file.dest)), f.sha256);
      }
      assert.ok(stream.destroyed);
      assert.deepEqual(await f.leftovers(), []);
    } finally {
      file.op.controller.abort();
      await settled;
    }
  });
}
