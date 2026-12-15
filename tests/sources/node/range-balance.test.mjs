import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkpointParts, lendTail, MAX_HANDOFFS, spreadResume } from '../../../backend/sources/range-balance.mjs';
import { rangeKey } from '../../../backend/sources/range-transfer.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { fixture, waitFor, MiB, digest, url, data } from '../transfer-fixture.mjs';

function unfinished(parts) {
  return parts.filter(p => p.next < p.end).reduce((gaps, p) => {
    if (gaps.at(-1)?.end === p.next) gaps.at(-1).end = p.end;
    else gaps.push({ start: p.next, end: p.end });
    return gaps;
  }, []);
}

function check(parts, size) {
  let start = 0;
  for (const p of parts) {
    assert.equal(p.start, start);
    assert.ok(p.start <= p.next && p.next <= p.end && p.end > p.start);
    start = p.end;
  }
  assert.equal(start, size);
  assert.ok(checkpointParts(parts).length <= 16);
}

test('arbitrary old checkpoints retain every island and partial prefix across split and compact', () => {
  for (const lanes of [1, 2, 4]) {
    for (let mask = 1; mask < 256; mask++) {
      const span = 13 * MiB + 11;
      const old = Array.from({ length: 16 }, (_, i) => {
        const start = i * span;
        const end = start + span;
        return { start, next: i < 8 && ((mask >> i) & 1) ? start + i * 1237 : end, end };
      });
      const fresh = spreadResume(old, lanes);
      check(fresh, 16 * span);
      assert.deepEqual(unfinished(fresh), unfinished(old));
      assert.deepEqual(unfinished(checkpointParts(fresh)), unfinished(old));
      assert.ok(fresh.filter(p => p.next < p.end).length <= Math.max(lanes, old.filter(p => p.next < p.end).length));
    }
  }
  const small = [{ start: 0, next: 1, end: 8 * MiB }];
  assert.deepEqual(spreadResume(small, 4), small);
});

test('no loans on fast, short or busy writes; control decisions do not count in-flight bytes as durable', () => {
  const part = { start: 0, next: 2000, end: 16 * MiB + 19 };
  const parts = [part];
  const lease = { part };
  assert.deepEqual(lendTail(parts, lease, 3, 0), []);
  part.next += 5 * MiB;
  assert.deepEqual(lendTail(parts, lease, 3, 1250), []);
  part.next += 2000;
  lease.writing = true;
  assert.deepEqual(lendTail(parts, lease, 3, 3000), []);
  lease.writing = false;
  const cursor = part.next;
  const helpers = lendTail(parts, lease, 3, 3100);
  assert.equal(helpers.length, 3);
  check(parts, 16 * MiB + 19);
  assert.deepEqual(unfinished(parts), [{ start: cursor, end: 16 * MiB + 19 }]);
  assert.equal(helpers[0].next, part.end);
  assert.equal(lendTail(parts, lease, 3, 6000).length, 0);
  assert.ok(helpers.every(p => p.end - p.next >= 2 * MiB));
});

test('one unmeasured helper receives a bounded share and needs another idle sample before a second handoff', () => {
  const part = { start: 0, next: MiB, end: 16 * MiB };
  const parts = [part];
  const lease = { part };
  assert.deepEqual(lendTail(parts, lease, 1, 0), []);
  part.next += MiB;
  const first = lendTail(parts, lease, 1, 1500);
  assert.equal(first.length, 1);
  assert.equal(first[0].end - first[0].start, Math.floor(14 * MiB * 0.3));
  check(parts, 16 * MiB);
  first[0].next = first[0].end;
  assert.deepEqual(lendTail(parts, lease, 1, 1750), []);
  part.next += MiB;
  assert.deepEqual(lendTail(parts, lease, 1, 2250), []);
  assert.equal(lendTail(parts, lease, 1, 3250).length, 1);
  check(parts, 16 * MiB);
  assert.deepEqual(unfinished(parts), [{ start: 3 * MiB, end: first[0].start }]);
});

test('a slow socket keeps a bounded prefix while free workers take its tail without a new attempt', async t => {
  let discarded = 0;
  const f = await fixture(t, { size: 48 * MiB + 137, policy: n => n ? { delay: 2 } : {
    delay: 44,
    mapChunk(chunk, start) {
      // The old server may already have buffered bytes after the new cut.
      // Poison only these bytes. Writing any of them over the faster helper's
      // finished slice must fail the final digest.
      const cut = Math.min(...f.requests.slice(4).map(r => r.start));
      if (start + chunk.length <= cut) return chunk;
      const copy = Buffer.from(chunk);
      for (let i = Math.max(0, cut - start); i < chunk.length; i++) {
        copy[i] ^= 0xff;
        discarded++;
      }
      return copy;
    },
  } });
  await f.center.configure({ parallelism: 4 });
  const file = f.task();
  const progress = [];
  const result = await file.start({ onProgress: bytes => progress.push(bytes) });
  assert.equal(result.attempts, 1);
  assert.ok(f.requests.length > 4 && f.requests.length <= 4 + MAX_HANDOFFS);
  assert.equal(file.view().reassignedSegments, f.requests.length - 4);
  assert.ok(f.peak() <= 4);
  assert.ok(f.requests[4].start > 0 && f.requests[4].end <= f.requests[0].end);
  assert.equal(f.requests[4].guard, '"release1"');
  assert.ok(discarded > 0);
  assert.equal(f.sent() - f.size, discarded);
  assert.equal(progress.at(-1), f.size);
  assert.ok(progress.every((bytes, i) => i === 0 || progress[i - 1] <= bytes));
  assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('an accepted but stalled 206 relinquishes its interval, with or without a written prefix', async t => {
  for (const stopAfter of [0, 65536]) {
    const f = await fixture(t, { size: 16 * MiB + 17,
      policy: n => n === 0 ? (stopAfter ? { stopAfter } : { stall: true }) : {} });
    const result = await f.task().start({ idleTimeoutMs: 7000 });
    assert.equal(result.attempts, 1);
    assert.equal(f.requests[2].start, stopAfter);
    assert.equal(f.requests.length, 3);
    assert.equal(f.sent(), f.size);
    assert.equal(result.hashes.sha256, f.sha256);
  }
});

test('pausing mid-handoff captures exact gaps and a new process can verify the result without replaying the written prefix', async t => {
  const f = await fixture(t, { size: 32 * MiB - 17,
    policy: n => ({ delay: n === 0 ? 40 : n >= 2 ? 3 : 1 }) });
  const a = f.task();
  const stopped = assert.rejects(a.start(), { code: 'CANCELED' });
  await waitFor(() => f.requests.length > 2);
  assert.ok(f.requests[2].end <= f.requests[0].end);
  a.control('pause');
  await waitFor(async () => (await f.leftovers()).some(name => name.endsWith('.json')));
  f.center.closing = true;
  a.op.controller.abort();
  await stopped;
  const key = rangeKey(url, a.options, ['core.install', 'A']);
  const saved = await f.center.store.read(key + '.json');
  check(saved.parts, f.size);
  const gaps = unfinished(saved.parts);
  const next = new TransferCenter(f.root);
  await next.initialize();
  const b = f.task(next);
  const start = f.requests.length;
  const result = await b.start();
  const newRanges = f.requests.slice(start).sort((a, b) => a.start - b.start);
  assert.ok(newRanges.every(r => r.guard === '"release1"'));
  assert.deepEqual(unfinished(newRanges.map(r => ({ next: r.start, end: r.end }))), gaps);
  assert.equal(newRanges.reduce((n, r) => n + r.end - r.start, 0) + result.resumedFrom, f.size);
  assert.equal(digest(await readFile(b.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('a resumed single large interval uses four guarded requests; short jobs and serial preference stay serial', async t => {
  for (const [lanes, prefix, expected] of [[4, 3 * MiB + 99, 4], [1, 3 * MiB + 99, 1], [4, 16 * MiB, 1]]) {
    const f = await fixture(t, { size: 22 * MiB + 11, delay: 1 });
    const file = f.task();
    await f.center.configure({ parallelism: lanes });
    const slot = await f.center.store.reserve(rangeKey(url, file.options, ['core.install', 'A']));
    await writeFile(slot.path, data.subarray(0, prefix), { mode: 0o600 });
    await slot.checkpoint({ size: f.size, tag: '"release1"', parts: [{ start: 0, next: prefix, end: f.size }] });
    slot.release();
    const result = await file.start();
    assert.equal(result.resumedFrom, prefix);
    assert.equal(f.peak(), expected);
    assert.equal(f.requests.length, expected);
    assert.equal(f.sent(), f.size - prefix);
    assert.equal(f.requests[0].start, prefix);
    assert.ok(f.requests.every(r => r.guard === '"release1"'));
  }
});

test('live lanes: a single resumed hole that later needs a tail handoff uses the new cap', async t => {
  const f = await fixture(t, { size: 9 * MiB, policy: () => ({ stall: true }) });
  const file = f.task();
  await f.center.configure({ parallelism: 4 });
  // Seven MiB is too small for two initial ranges, but a slow response can
  // later lend two smaller pieces. Shrink before the first balance sample.
  const prefix = 2 * MiB;
  const slot = await f.center.store.reserve(rangeKey(url, file.options, ['core.install', 'A']));
  await writeFile(slot.path, data.subarray(0, prefix), { mode: 0o600 });
  await slot.checkpoint({ size: f.size, tag: '"release1"', parts: [{ start: 0, next: prefix, end: f.size }] });
  slot.release();
  let now = 0, requests = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(performance, 'now', () => now);
  const first = new PassThrough();
  const stopped = assert.rejects(file.start({ requestImpl: async (address, options) => {
    if (requests++) return f.requestImpl(address, options);
    return { status: 206, stream: first, headers: { etag: '"release1"',
      'content-range': 'bytes ' + prefix + '-' + (f.size - 1) + '/' + f.size } };
  } }), { code: 'CANCELED' });
  try {
    first.write(data.subarray(prefix, prefix + 4096));
    await waitFor(() => file.view().bytes === prefix + 4096);
    await f.center.configure({ parallelism: 2 });
    assert.equal(requests, 1);
    assert.equal(file.view().liveParallelism, undefined);
    now = 250;
    t.mock.timers.tick(250);
    first.write(data.subarray(prefix + 4096, prefix + 8192));
    await waitFor(() => file.view().bytes === prefix + 8192);
    now += 1250;
    t.mock.timers.tick(1250);
    await waitFor(() => f.requests.length > 0);
    assert.equal(requests, 2);
    assert.equal(file.view().connections, 2);
    assert.deepEqual(file.view().liveParallelism, { target: 2, pending: 0 });
    assert.equal(f.requests[0].guard, '"release1"');
  } finally {
    file.op.controller.abort();
    await stopped;
  }
});

test('a helper with a new representation forces a clean serial response; 429 preserves accepted bytes and downgrades', async t => {
  for (const [fallback, behavior] of [['range', { tag: '"release2"' }], ['limit', { status: 429 }]]) {
    const f = await fixture(t, { size: 20 * MiB + 17, policy: n => n === 0 ? { delay: 45 } : n === 2 ? behavior : {} });
    const file = f.task();
    const result = await file.start();
    assert.equal(file.view().fallback, fallback);
    assert.equal(file.view().reassignedSegments, 1, 'a refused helper was assigned work but is not counted twice on fallback');
    assert.equal(result.attempts, 2);
    assert.equal(f.requests[2].guard, '"release1"');
    assert.equal(Boolean(f.requests[3].range), fallback === 'limit');
    assert.ok(f.requests.slice(3).every(r => r.active === 0));
    assert.equal(digest(await readFile(file.dest)), f.sha256);
    assert.deepEqual(await f.leftovers(), []);
  }
});

test('cancellation drains all lent ranges with no publication or orphaned checkpoint', async t => {
  const f = await fixture(t, { size: 24 * MiB + 37, policy: n => ({ delay: n === 0 ? 40 : n >= 2 ? 4 : 1 }) });
  const file = f.task();
  const canceled = assert.rejects(file.start(), { code: 'CANCELED' });
  await waitFor(() => f.requests.length > 2);
  file.op.controller.abort();
  await canceled;
  const count = f.requests.length;
  await sleep(300);
  assert.equal(f.requests.length, count);
  await assert.rejects(readFile(file.dest), { code: 'ENOENT' });
  assert.deepEqual(await f.leftovers(), []);
});
