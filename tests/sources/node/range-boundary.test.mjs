import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { lendTail } from '../../../backend/sources/range-balance.mjs';
import { data, digest, fixture, MiB, observeRates, waitFor } from '../transfer-fixture.mjs';

const KiB = 1024;

function split({ remaining = 10 * MiB + 2, slots = 1, rate = 4 * MiB, owner, sample,
  block = 16 * KiB, advance = 320 * KiB } = {}) {
  const cursor = 2 * MiB;
  const part = { start: 0, next: cursor - advance, end: cursor + remaining };
  const parts = [part];
  const lease = { part, validator: '"release1"', origin: 'https://example.invalid', stream: {},
    observing: true, localMs: 0, from: 0, opened: 0 };
  assert.deepEqual(lendTail(parts, lease, slots, 4750), []);
  Object.assign(lease.sample, { block, blocks: Math.floor(advance / block), lastRead: 5900, ...sample });
  Object.assign(lease, owner);
  part.next = cursor;
  const helpers = lendTail(parts, lease, slots, 6000, rate);
  assert.equal(helpers.length, slots);
  assert.equal(part.next, cursor);
  assert.equal(helpers[0].start, part.end);
  assert.ok(helpers.every(h => h.end - h.start >= 2 * MiB));
  assert.equal(helpers.at(-1).end, cursor + remaining);
  return part.end - cursor;
}

test('the measured cut preserves weighting, minimum shares and slow-tail eligibility', () => {
  assert.equal(split(), 5 * MiB + 16 * KiB);
  assert.equal(split({ slots: 3, remaining: 8 * MiB + 13 }), MiB / 2 + 16 * KiB);
  // No spare bytes beyond the helper minimum. Do not borrow any of them.
  assert.equal(split({ remaining: 4 * MiB + 2, rate: 0 }), 2 * MiB + 2);
  // A rounded slow interval must not qualify for an additional loan.
  assert.equal(split({ remaining: 8 * MiB - 24000 }), 4 * MiB - 12000);
  // A 1.5 s advantage at 1/3 MiB/s would disappear if this cut moved.
  assert.equal(split({ remaining: 5 * MiB + 2 }), 2.5 * MiB + 1);
  // The measured rate covers the original small share in two slow windows,
  // but rounding it up would put it past that boundary and below 2 MiB.
  assert.equal(split({ slots: 3, remaining: 8 * MiB + 13, advance: 128 * KiB + 1 }), MiB / 2 + 1);
});

test('sparse, stale or busy observations preserve the original weighted cut', () => {
  for (const sample of [{ blocks: 7 }, { block: 0 }, { lastRead: 5000 }, { block: 64 * KiB }]) {
    assert.equal(split({ sample }), 5 * MiB + 1);
  }
  assert.equal(split({ owner: { buffered: 1024 } }), 5 * MiB + 1);
  assert.equal(split({ remaining: 10 * MiB - 2 }), 5 * MiB - 1, 'only one byte to gain');
  for (const owner of [{ busySince: 5999 }, { localMs: 400 }, { stream: { readableLength: 16 * KiB } }]) {
    const remaining = 8 * MiB + 6 - 7001 - 160 * KiB;
    assert.equal(split({ remaining, owner }), remaining - Math.floor(remaining * 0.3));
  }
});

// Only the first response has controlled read boundaries. Its siblings and
// helpers use loopback HTTP. The irregular control carries exactly the same
// bytes at exactly the same cursors on each 250 ms balance tick.
async function run(t, { lanes = 2, block = 16 * KiB, first = 7001, change } = {}) {
  const f = await fixture(t, { size: lanes * 8 * MiB + 13 });
  await f.center.configure({ parallelism: lanes });
  const job = f.task();
  if (change === 'grants') {
    const take = f.center.bandwidth.take.bind(f.center.bandwidth);
    t.mock.method(f.center.bandwidth, 'take', (owner, bytes, signal) => take(owner, Math.min(bytes, 8 * KiB), signal));
  }
  const grants = observeRates(t, f.center, [job]);
  const stream = new PassThrough({ objectMode: true });
  const end = Math.floor(f.size / lanes);
  let now = 0, cursor = 0, opened = false;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(performance, 'now', () => now);
  const tick = () => { now += 250; t.mock.timers.tick(250); };
  const pending = job.start({ requestImpl: async (address, options) => {
    if (opened) return f.requestImpl(address, options);
    opened = true;
    assert.equal(options.headers.range, 'bytes=0-' + (end - 1));
    const headers = { etag: change === 'weak' ? 'W/"release1"' : '"release1"',
      'content-length': String(end), 'content-range': 'bytes 0-' + (end - 1) + '/' + f.size };
    if (change === 'unknown length') delete headers['content-length'];
    return { status: 206, headers, stream };
  } });
  const drained = Promise.allSettled([pending]);
  const push = length => {
    stream.write(data.subarray(cursor, cursor + length));
    cursor += length;
  };
  try {
    await waitFor(() => f.requests.length === lanes - 1 && job.view().connections === 1);
    tick();
    push(first);
    for (let i = 0; i < 5; i++) {
      const jitter = change === 'jitter' && i === 3 ? 43 : 0;
      push(block - jitter);
      push(block + jitter);
      await waitFor(() => job.view().bytes === f.size - end + cursor);
      if (change === 'limit' && i === 3) {
        await f.center.configure({ limitKiBps: 128 });
        await f.center.configure({ limitKiBps: 0 });
        // New policy, same response. Only two blocks in the fresh window.
        for (let j = 0; j < 4; j++) tick();
      }
      tick();
    }
    await waitFor(() => f.requests.length >= lanes && job.view().connections === 1);
    const helpers = f.requests.slice(lanes - 1).sort((a, b) => a.start - b.start);
    const cut = helpers[0].start;
    const remaining = end - cursor;
    const ordinary = lanes === 2 ? end - Math.floor(remaining * 0.3) : cursor + Math.floor(remaining / 3);
    const predicted = cursor + Math.ceil((ordinary - cursor) / block) * block;
    assert.ok(predicted - ordinary >= block / 2);
    assert.equal(helpers.length, lanes === 2 ? 1 : 2);
    assert.ok(helpers.every((r, i) => r.end - r.start >= 2 * MiB && r.guard === '"release1"' &&
      (!i || helpers[i - 1].end === r.start)));
    assert.equal(helpers.at(-1).end, end);
    assert.equal(job.view().bytes, f.size - cut + cursor);
    assert.equal(job.view().reassignedSegments, helpers.length);
    const aligned = !['weak', 'unknown length', 'jitter', 'grants', 'limit'].includes(change);
    assert.equal(cut, aligned ? predicted : ordinary);
    if (change === 'pause') {
      const saved = f.size - cut + cursor;
      job.control('pause');
      await waitFor(() => job.view().pauseCheckpoint?.state === 'saved');
      assert.equal(job.view().pauseCheckpoint.bytes, saved);
      job.control('resume');
      assert.equal((await pending).resumedFrom, saved);
      const last = f.requests.at(-1);
      assert.deepEqual([last.start, last.end, last.guard], [cursor, cut, '"release1"']);
    } else if (change === 'corrupt') {
      stream.write(Buffer.alloc(block, 0xff));
      cursor += block;
      while (cursor < cut) push(block);
      await assert.rejects(pending, { code: 'HASH_MISMATCH' });
      await assert.rejects(readFile(job.dest), { code: 'ENOENT' });
      assert.deepEqual(await f.leftovers(), []);
      return;
    } else {
      if (change === 'late') push(block - 301);
      while (cursor < cut) push(block);
    }
    const result = await pending;
    const extra = change === 'pause' ? 0 : cursor - cut;
    t.diagnostic(JSON.stringify({ lanes, block, first, ordinary, cut, extra, received: job.view().receivedBytes }));
    assert.equal(f.sent() + cursor, f.size + extra);
    // The entire final read arrived, but a donor need not ask for another
    // quota slice after the grant that covered the last byte it owns.
    const chargedExtra = change === 'grants' ? extra % (8 * KiB) : extra;
    assert.deepEqual(grants.counts(), [f.size + chargedExtra]);
    assert.equal(job.view().receivedBytes, f.size + extra);
    assert.equal(job.view().handoffOverlapBytes ?? 0, extra);
    assert.equal(job.view().bytes, f.size);
    assert.equal(result.attempts, 1);
    assert.equal(result.hashes.sha256, f.sha256);
    assert.equal(digest(await readFile(job.dest)), f.sha256);
    assert.deepEqual(await f.leftovers(), []);
    return extra;
  } finally {
    job.op.controller.abort();
    await drained;
  }
}

test('stable 206 reads after a short first chunk avoid a partial donor block', async t => {
  assert.equal(await run(t), 0);
});

test('a four-lane loan uses the measured non-power-of-two block and keeps both helpers', async t => {
  assert.equal(await run(t, { lanes: 4, block: 12_001 }), 0);
});

test('a shifted cut cannot publish a damaged donor', t => run(t, { change: 'corrupt' }));

for (const change of ['weak', 'unknown length', 'jitter', 'grants', 'limit', 'late', 'pause']) {
  test('only verified stable reads may move the cut, actual traffic and checkpoints stay exact / ' + change, async t => {
    const extra = await run(t, { change });
    if (change === 'pause') assert.equal(extra, 0);
    else assert.ok(extra > 0);
  });
}
