import assert from 'node:assert/strict';
import test from 'node:test';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { SlowTail } from '../../../backend/sources/range-balance.mjs';
import { rangeKey } from '../../../backend/sources/range-transfer.mjs';
import { fixture, waitFor, MiB, digest, url, data } from '../transfer-fixture.mjs';

const KiB = 1024;

test('real HTTP: a four-lane download replaces the trickling last range once at its exact file cursor', async t => {
  const f = await fixture(t, { size: 16 * MiB + 37,
    policy: n => n === 0 ? { chunkBytes: 4 * KiB, delay: 500 } : { delay: 1 } });
  await f.center.configure({ parallelism: 4 });
  const file = f.task();
  const start = performance.now();
  const timer = setTimeout(() => file.op.controller.abort(), 16_000);
  const progress = [];
  let result;
  try { result = await file.start({ onProgress: bytes => progress.push(bytes) }); }
  finally { clearTimeout(timer); }
  assert.equal(f.requests.length, 5);
  const replacement = f.requests.at(-1);
  const elapsed = Math.round(performance.now() - start);
  t.diagnostic(JSON.stringify({ size: f.size, elapsed, start: replacement.start, end: replacement.end,
    requests: f.requests.length, peak: f.peak(), sent: f.sent(), slowRestarts: file.view().slowRestarts }));
  assert.ok(elapsed >= 5000);
  assert.equal(file.view().slowRestarts, 1);
  assert.equal(result.attempts, 1);
  assert.ok(replacement.start > 0 && replacement.end - replacement.start < 4 * MiB);
  assert.equal(replacement.end, f.requests[0].end);
  assert.equal(replacement.guard, '"release1"');
  assert.ok(f.peak() <= 4);
  assert.ok(progress.every((bytes, i) => bytes <= f.size && (!i || bytes >= progress[i - 1])));
  assert.equal(progress.at(-1), f.size);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

// Keep the real workers, file, checksums, checkpoint store and response
// validation. Only advance the 250 ms balance timer, and feed the first
// socket one precise chunk at a time. All other HTTP runs on loopback.
async function controlled(t, { size = 8 * MiB + 17, prefix = 128 * KiB,
  policy, slowReplacement = false } = {}) {
  const f = await fixture(t, { size, policy });
  const file = f.task();
  let now = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(performance, 'now', () => now);
  const tick = () => { now += 250; t.mock.timers.tick(250); };
  const streams = [];
  const requestImpl = async (address, options) => {
    if (streams.length && (!slowReplacement || !streams.at(-1).stream.destroyed)) return f.requestImpl(address, options);
    const match = /^bytes=(\d+)-(\d+)$/.exec(options.headers.range);
    const start = Number(match[1]), end = Number(match[2]) + 1;
    const stream = new PassThrough();
    streams.push({ stream, start, next: start, end, guard: options.headers['if-range'] });
    return { status: 206, stream, headers: { etag: '"release1"', 'content-length': String(end - start),
      'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + size } };
  };
  const result = file.start({ requestImpl });
  result.catch(() => {});
  t.after(async () => { file.op.controller.abort(); await result.catch(() => {}); });
  await waitFor(() => streams.length && f.requests.length === 1 && file.view().connections === 1);
  const push = async count => {
    const lane = streams.at(-1);
    assert.ok(!lane.stream.destroyed);
    const prior = file.view().bytes;
    const end = Math.min(lane.next + count, lane.end);
    lane.stream.write(data.subarray(lane.next, end));
    if (end === lane.end) lane.stream.end();
    await waitFor(() => file.view().bytes === prior + end - lane.next);
    lane.next = end;
  };
  const feed = async (n, bytes = 4 * KiB) => {
    for (let i = 0; i < n; i++) {
      await push(bytes);
      tick();
    }
  };
  await push(prefix);
  tick();
  return { f, file, result, tick, streams, push, feed };
}

test('an observed faster sibling can recover a 1.38 MB hole even above 64 KiB/s, using only its exact remaining range', async t => {
  const { f, file, result, feed, streams } = await controlled(t, { prefix: 4 * MiB - 1_380_000 });
  const first = streams[0];
  await feed(19, 26 * KiB);
  assert.equal(first.stream.destroyed, false);
  assert.equal(f.requests.length, 1);
  await feed(1, 26 * KiB);
  const completed = await result;
  assert.equal(first.stream.destroyed, true);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].range, 'bytes=' + first.next + '-' + (first.end - 1));
  assert.equal(f.requests[1].guard, '"release1"');
  assert.equal(f.sent() + first.next, f.size);
  assert.equal(file.view().receivedBytes, f.size);
  assert.equal(file.view().slowRestarts, 1);
  assert.equal(completed.attempts, 1);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('a fourth burst at the window boundary gets one exact-cursor recovery only after enough extra network wait', async t => {
  const { f, file, result, push, tick, streams } = await controlled(t, { prefix: 4 * MiB - 1_391_390 });
  const first = streams[0];
  // 384 KiB per 2.5 s window, ~591 KiB left. At the completed peer's
  // 2 MiB/s, the 4 s gain test still fails after another 500 ms.
  for (let step = 1; step <= 22; step++) {
    if (step % 6 === 2) await push(192 * KiB);
    tick();
    assert.equal(first.stream.destroyed, false);
  }
  tick();
  assert.equal(first.stream.destroyed, true);
  const done = await result;
  assert.equal(done.attempts, 1);
  assert.equal(file.view().slowRestarts, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].range, 'bytes=' + first.next + '-' + (first.end - 1));
  assert.equal(f.requests[1].guard, '"release1"');
  assert.equal(f.sent() + first.next, f.size);
  assert.equal(file.view().receivedBytes, f.size);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('a fully silent small tail after a late packet yields only after the normal quick idle deadline', async t => {
  const { f, file, result, push, tick, streams } = await controlled(t, { prefix: 3 * MiB });
  const first = streams[0];
  for (let i = 0; i < 13; i++) tick();
  await push(16 * KiB);
  tick();
  for (let i = 0; i < 49; i++) tick();
  assert.equal(first.stream.destroyed, false);
  tick();
  assert.equal(first.stream.destroyed, true);
  const completed = await result;
  assert.equal(completed.attempts, 1);
  assert.equal(file.view().slowRestarts, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].start, first.next);
  assert.equal(f.sent() + first.next, f.size);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
});

test('a cap or lane revision between ticks invalidates the measured sibling as well as the slow windows', async t => {
  for (const change of ['temporary-cap', 'lane-count']) {
    await t.test(change, async t => {
      const { f, file, result, feed, streams, push } = await controlled(t);
      await feed(19, 26 * KiB);
      if (change === 'temporary-cap') {
        await f.center.configure({ limitKiBps: 256 });
        await f.center.configure({ limitKiBps: 0 });
      } else await f.center.configure({ parallelism: 4 });
      await feed(24, 26 * KiB);
      assert.equal(file.view().slowRestarts, undefined);
      assert.equal(f.requests.length, 1);
      await push(streams[0].end - streams[0].next);
      assert.equal((await result).hashes.sha256, f.sha256);
    });
  }
});

test('pausing before a decision keeps the written prefix but not a fast sibling from the previous round', async t => {
  const { f, file, result, streams, feed, tick } = await controlled(t, { prefix: 2 * MiB, slowReplacement: true });
  await feed(19, 26 * KiB);
  const cursor = streams[0].next;
  file.control('pause');
  await waitFor(() => file.view().pauseCheckpoint?.state === 'saved');
  for (let i = 0; i < 10; i++) tick();
  assert.equal(streams.length, 1);
  file.control('resume');
  await waitFor(() => streams.length === 2);
  assert.equal(streams[1].start, cursor);
  assert.equal(streams[1].guard, '"release1"');
  await feed(22, 26 * KiB);
  assert.equal(file.view().slowRestarts, undefined);
  assert.equal(streams.length, 2);
  assert.equal(f.requests.length, 1);
  file.op.controller.abort();
  await assert.rejects(result, { code: 'CANCELED' });
  assert.ok(streams.every(lane => lane.stream.destroyed));
  assert.deepEqual(await f.leftovers(), []);
});

test('one exhausted loan budget still permits one small-hole recovery with no skipped or repeated offsets', async t => {
  const { f, file, streams, result, feed } = await controlled(t, { size: 32 * MiB });
  const first = streams[0];
  for (let i = 0; i < 4; i++) {
    if (i) await feed(1);
    await feed(5);
    await waitFor(() => f.requests.length === i + 2 && file.view().connections === 1);
    assert.equal(file.view().slowRestarts, undefined);
  }
  const end = f.requests.at(-1).start;
  assert.ok(end - first.next < 4 * MiB);
  await feed(21);
  const completed = await result;
  assert.equal(first.stream.destroyed, true);
  assert.equal(completed.attempts, 1);
  assert.equal(f.requests.length, 6);
  const final = f.requests.at(-1);
  assert.equal(final.guard, '"release1"');
  assert.equal(final.start, first.next);
  assert.equal(final.end, end);
  assert.equal(f.sent() + first.next, f.size);
  assert.equal(file.view().slowRestarts, 1);
  assert.ok(f.peak() <= 2);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('a second trickle cannot create a restart loop; pause, resume and cancellation keep the same lease budget', async t => {
  const { f, file, result, streams, feed, push } = await controlled(t, { slowReplacement: true });
  await feed(20);
  await waitFor(() => streams.length === 2);
  assert.equal(streams[1].start, streams[0].next);
  assert.equal(streams[1].guard, '"release1"');
  await push(MiB);
  await feed(25);
  assert.equal(streams.length, 2);
  assert.equal(file.view().slowRestarts, 1);
  const cursor = streams[1].next;
  file.control('pause');
  await waitFor(async () => (await f.leftovers()).some(name => name.endsWith('.json')) && streams[1].stream.destroyed);
  const key = rangeKey(url, file.options, ['core.install', 'A']);
  const saved = await f.center.store.read(key + '.json');
  assert.equal(saved.parts[0].next, cursor);
  assert.equal(saved.parts[0].end, streams[1].end);
  assert.equal(saved.tag, '"release1"');
  file.control('resume');
  await waitFor(() => streams.length === 3);
  assert.equal(streams[2].start, cursor);
  assert.equal(streams[2].guard, saved.tag);
  await push(MiB);
  await feed(25);
  assert.equal(streams.length, 3);
  assert.equal(file.view().slowRestarts, 1);
  file.op.controller.abort();
  await assert.rejects(result, { code: 'CANCELED' });
  assert.ok(streams.every(lane => lane.stream.destroyed));
  await assert.rejects(readFile(file.dest), { code: 'ENOENT' });
  assert.deepEqual(await f.leftovers(), []);
});

test('even a game cap entirely between ticks discards both the early reference and the pending slow window', async t => {
  const { f, file, result, streams, feed, push, tick } = await controlled(t);
  await f.center.configure({ gameLimitKiBps: 32 });
  await feed(19);
  f.center.setGameActive(true);
  assert.equal(f.center.bandwidth.limitKiBps, 32);
  f.center.setGameActive(false);
  assert.equal(f.center.bandwidth.limitKiBps, 0);
  await feed(24);
  assert.equal(file.view().slowRestarts, undefined);
  assert.equal(streams[0].stream.destroyed, false);
  await push(2 * MiB);
  tick();
  await feed(20);
  await result;
  assert.equal(file.view().slowRestarts, 1);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
});

test('file writes and pacing delays between ticks cannot be mistaken for a slow peer', async t => {
  const { f, file, result, streams, push, tick } = await controlled(t);
  const probe = await open(join(f.root, 'probe'), 'wx');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const write = proto.write;
  const delayed = t.mock.method(proto, 'write', function (...args) {
    if (args[2] === 4 * KiB) tick();
    return write.apply(this, args);
  });
  for (let i = 0; i < 24; i++) {
    await push(4 * KiB);
    tick();
  }
  delayed.mock.restore();
  const take = f.center.bandwidth.take.bind(f.center.bandwidth);
  const paced = t.mock.method(f.center.bandwidth, 'take', async (...args) => {
    tick();
    return take(...args);
  });
  for (let i = 0; i < 24; i++) {
    await push(4 * KiB);
    tick();
  }
  paced.mock.restore();
  assert.equal(file.view().slowRestarts, undefined);
  assert.equal(f.requests.length, 1);
  await push(streams[0].end - streams[0].next);
  await result;
  assert.equal(digest(await readFile(file.dest)), f.sha256);
});

test('recovery keeps representation checks, server cooldown fallback and the mandatory final hash', async t => {
  for (const [label, behavior] of [
    ['changed ETag', { tag: '"different"' }], ['ignored range', { full: true }],
    ['rate limited', { status: 429 }], ['corruption', { corrupt: true }],
  ]) {
    await t.test(label, async t => {
      const { f, file, streams, result, feed } = await controlled(t, { policy: i => i === 1 ? behavior : {} });
      await feed(20);
      if (behavior.corrupt) {
        await assert.rejects(result, { code: 'HASH_MISMATCH' });
        await assert.rejects(readFile(file.dest), { code: 'ENOENT' });
        assert.equal(f.requests.length, 2);
      } else {
        const completed = await result;
        assert.equal(completed.attempts, behavior.full ? 1 : 2);
        assert.equal(file.view().fallback, behavior.status ? 'limit' : 'range');
        assert.equal(f.requests.length, behavior.full ? 2 : 3);
        if (behavior.status) {
          assert.equal(f.requests[2].start, streams[0].next);
          assert.equal(f.requests[2].guard, '"release1"');
        } else if (!behavior.full) assert.equal(f.requests[2].range, undefined);
        assert.equal(digest(await readFile(file.dest)), f.sha256);
      }
      assert.equal(file.view().slowRestarts, 1);
      assert.equal(f.requests[1].guard, '"release1"');
      assert.equal(f.requests[1].range, 'bytes=' + streams[0].next + '-' + (streams[0].end - 1));
      assert.deepEqual(await f.leftovers(), []);
    });
  }
});

function simulation({ earlier = 1024, tail = 8, remaining = MiB, lanes = 4,
  tickGap = 0, buffered = 0, pausedWriter = false, loans = 0 } = {}) {
  const previous = 50 * MiB; // saved data must never enter the reference rate
  const recovery = new SlowTail(0, previous, lanes);
  let now = 0;
  let total = previous;
  for (let i = 0; i < 16; i++) {
    total += earlier * KiB * lanes / 4;
    now += 250;
    recovery.observe(now, total, null);
  }
  const part = { next: 0, end: remaining + 5 * tail * KiB };
  const owner = { part, stream: { destroy() {}, readableLength: buffered }, localMs: 0, writing: pausedWriter };
  assert.equal(recovery.observe(now, total, owner, loans), false);
  for (let i = 1; i <= 20; i++) {
    now += 250 + (i === 15 ? tickGap : 0);
    part.next += tail * KiB / 4;
    if (recovery.observe(now, total + part.next, owner, loans)) return i;
  }
  return null;
}

test('requires an earlier measured advantage, two slow windows, a long ETA and at least 256 KiB still missing', () => {
  assert.equal(simulation({ remaining: 256 * KiB }), 20);
  assert.equal(simulation({ remaining: 256 * KiB - 1 }), null);
  assert.equal(simulation({ remaining: 256 * KiB, tail: 16 }), null); // only 16 s left
  assert.equal(simulation({ remaining: 5 * MiB, loans: 1 }), null);
  assert.equal(simulation({ remaining: 5 * MiB, loans: 0 }), 20);
  assert.equal(simulation({ remaining: 2 * MiB, tail: 64 }), 20);
  assert.equal(simulation({ remaining: 2 * MiB, tail: 65 }), null);
  assert.equal(simulation({ earlier: 120, tail: 16 }), null); // less than 8x
  assert.equal(simulation({ earlier: 128, tail: 16 }), 20);
  assert.equal(simulation({ earlier: 32, tail: 32 }), null);
  assert.equal(simulation({ earlier: 0 }), null);
  assert.equal(simulation({ tail: 0 }), null); // idle timeout already owns silence
  assert.equal(simulation({ lanes: 1 }), null);
  assert.equal(simulation({ tickGap: 2500 }), null);
  assert.equal(simulation({ buffered: KiB }), null);
  assert.equal(simulation({ pausedWriter: true }), null);
  const options = { size: 8 * MiB, hashes: { md5: 'a'.repeat(32) } };
  assert.equal(rangeKey(url, options, ['core.install', 'A']), null);
  assert.equal(rangeKey(url, { ...options, hashes: { sha1: 'bad' } }, ['core.install', 'A']), null);
});

test('individual progress packets five seconds apart can recover; a fast second window cancels the suspicion', () => {
  for (const recover of [true, false]) {
    const monitor = new SlowTail(0, 0, 4);
    const part = { next: 46_001_267, end: 50_127_746 };
    const owner = { part, localMs: 0, stream: { destroy() {} } };
    let bytes = 52_800_000;
    for (let step = 1; step <= 41; step++) {
      if (step === 21 || step === 41) {
        const delta = recover || step === 21 ? 32768 : MiB;
        part.next += delta;
        bytes += delta;
      }
      assert.equal(monitor.observe(step * 250, bytes, owner), step === 41 && recover);
    }
  }
});

test('peer-assisted recovery requires recent comparable 206 bytes, sustained contrast and useful time left', () => {
  const origin = 'https://piston-data.mojang.com';
  function observe({ first = 240, second = 280, left = 850, peerAge = 0, peerOrigin = origin,
    duration = 2000, advance = 2 * MiB, retired = false, busy = 0, buffered = 0, lanes = 4 } = {}) {
    // Include large saved islands. Only network bytes from the finished
    // lease can prove a strong sibling, not its absolute ending position.
    const from = 40 * MiB;
    const monitor = new SlowTail(0, from, lanes);
    const peer = { part: { next: from + advance, end: from + advance }, from,
      origin: peerOrigin, since: 0, retired };
    monitor.completed(duration, peer);
    const part = { next: 0, end: (first + second + left) * KiB };
    const owner = { part, origin, stream: { destroy() {}, readableLength: buffered }, localMs: 0 };
    const tick = now => monitor.observe(now, peer.part.next + part.next, owner);
    let now = duration + peerAge;
    monitor.observe(now - 250, peer.part.next, null);
    assert.equal(tick(now), false);
    for (const amount of [first, second]) {
      for (let step = 0; step < 10; step++) {
        now += 250 + busy;
        owner.localMs += busy;
        if (step === 5) part.next += amount * KiB;
        if (tick(now)) return true;
      }
    }
    return false;
  }
  assert.equal(observe(), true);
  assert.equal(observe({ first: 384, second: 192 }), true); // uneven packets
  assert.equal(observe({ first: 192, second: 384 }), true);
  for (const negative of [
    { peerAge: 16000 }, { peerOrigin: 'https://different.example' }, { retired: true },
    { advance: MiB - 1 }, { duration: 6000 }, { duration: 5200 }, // slow or <4x
    { second: 660 }, { first: 500, second: 500 }, { first: 90, second: 500, left: 720 },
    { left: 511 }, { left: 4096 }, { lanes: 1 }, { buffered: 1 }, { busy: 100 },
  ]) assert.equal(observe(negative), false, JSON.stringify(negative));
});

test('burst ETA recheck preserves evidence only across a brief, drained write and never dilutes rate guards', () => {
  const origin = 'https://piston-data.mojang.com';
  const validator = '"one"';
  function decision({ first = 384, second = 384, remaining = 604958, peerRate = 2048,
    peerOrigin = origin, tag = validator, local = 0, backlog = 0, writing = true,
    steady = false, rebound = false, delayed = false, expired = false, shortened = false } = {}) {
    const monitor = new SlowTail(0, 0, 4);
    const bytes = peerRate * KiB * 2;
    monitor.completed(2000, { origin: peerOrigin, validator: tag, since: 0, from: 0,
      wireEnd: shortened ? bytes + MiB : bytes, part: { next: bytes, end: bytes } });
    const part = { next: 0, end: (first + second) * KiB + remaining };
    const owner = { part, origin, validator, stream: { destroy() {} }, localMs: 0 };
    let now = expired ? 16750 : 2000;
    monitor.observe(now - 250, bytes, null);
    monitor.observe(now, bytes, owner);
    for (let i = 1; i <= 24; i++) {
      now += 250;
      if (steady) part.next = Math.floor(Math.min(i, 20) * first * KiB / 10);
      // While the third burst is in flight, the disk cursor stays put.
      else if (i === 2 || i === 8) part.next += first * KiB / 2;
      else if (i === 14 + backlog || i === 20) part.next += second * KiB / 2;
      if (i === 21 && rebound) part.next += KiB;
      if ((i === 21 || i === 22) && delayed) owner.localMs += 140;
      const queued = i >= 14 && i < 14 + backlog;
      owner.stream.readableLength = queued ? 16384 : 0;
      owner.writing = queued && writing;
      owner.busySince = owner.writing ? now - 1 : undefined;
      if (i === 14 + backlog) {
        owner.localMs += local;
        now += local;
      }
      if (monitor.observe(now, bytes + part.next, owner, 4)) return i;
    }
    return null;
  }
  assert.equal(decision(), 23);
  assert.equal(decision({ backlog: 1, local: 2 }), 23);
  assert.equal(decision({ backlog: 1, local: 2, remaining: MiB }), 20);
  for (const negative of [
    { backlog: 1, local: 26 }, { backlog: 2, local: 2 }, { backlog: 1, writing: false },
    { peerOrigin: 'https://different.example' }, { tag: null }, { tag: '"two"' }, { shortened: true },
    { rebound: true }, { delayed: true }, { expired: true }, { steady: true },
    { remaining: 512 * KiB }, // still too little gain at the end of the short recheck
    { first: 650, second: 200, remaining: MiB }, // peak over 256 KiB/s
    { first: 490, second: 490, remaining: MiB }, // mean over 192 KiB/s
    { peerRate: 600, remaining: MiB }, // less than four times the original mean
  ]) assert.equal(decision(negative), null, JSON.stringify(negative));
});

test('live user limits and switching to serial each suppress recovery', async t => {
  const { f, file, result, streams, push, feed, tick } = await controlled(t);
  await feed(14);
  await f.center.configure({ limitKiBps: 128 });
  for (let i = 0; i < 24; i++) {
    const written = push(4 * KiB);
    tick();
    await written;
  }
  await f.center.configure({ limitKiBps: 0, parallelism: 1 });
  await push(2 * MiB);
  await feed(24);
  assert.equal(file.view().slowRestarts, undefined);
  assert.equal(f.requests.length, 1);
  await push(streams[0].end - streams[0].next);
  assert.equal((await result).hashes.sha256, f.sha256);
});
