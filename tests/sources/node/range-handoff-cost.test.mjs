import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { data, digest, fixture, observeRates, waitFor } from '../transfer-fixture.mjs';

const size = 51_437_498;
const block = 32 * 1024;

// The donor is the only scripted response. After the other three real HTTP
// workers finish, advance one observation window at a known file position.
// Use the actual helper ranges to find the cut, never an assumed percentage.
async function handoff(t, run) {
  const f = await fixture(t, { size });
  await f.center.configure({ parallelism: 4 });
  const job = f.task();
  const grants = observeRates(t, f.center, [job]);
  const stream = new PassThrough();
  let end, now = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(performance, 'now', () => now);
  const pending = job.start({ requestImpl: async (address, options) => {
    if (end) return f.requestImpl(address, options);
    end = 1 + Number(options.headers.range.match(/^bytes=0-(\d+)$/)[1]);
    return { status: 206, stream, headers: { etag: '"release1"', 'content-length': String(end),
      'content-range': 'bytes 0-' + (end - 1) + '/' + size } };
  } });
  const drained = Promise.allSettled([pending]);
  try {
    await waitFor(() => f.requests.length === 3 && job.view().connections === 1);
    now = 250;
    t.mock.timers.tick(250);
    let cursor = 0;
    const advance = async count => {
      const before = job.view().bytes;
      stream.write(data.subarray(cursor, cursor + count));
      await waitFor(() => job.view().bytes === before + count);
      cursor += count;
    };
    await advance(56 * block);
    for (let i = 0; i < 9; i++) await advance(block);
    now += 1250;
    t.mock.timers.tick(1250);
    await waitFor(() => f.requests.length > 3 && job.view().connections === 1);
    const helpers = f.requests.slice(3).sort((a, b) => a.start - b.start);
    const cut = helpers[0].start;
    assert.ok(cursor < cut && cut < end);
    assert.equal(helpers.at(-1).end, end);
    assert.ok(helpers.every((r, i) => r.guard === '"release1"' && (!i || helpers[i - 1].end === r.start)));
    assert.equal(job.view().receivedBytes, size - cut + cursor);
    assert.equal(job.view().bytes, size - cut + cursor);
    await run({ cut, cursor, advance, stream, f, job, pending, grants });
    const result = await pending;
    assert.equal(result.attempts, 1);
    assert.equal(job.view().fallback, null);
    assert.equal(job.view().bytes, size);
    assert.equal(job.view().total, size);
    assert.equal(result.hashes.sha256, f.sha256);
    assert.equal(digest(await readFile(job.dest)), f.sha256);
    assert.deepEqual(await f.leftovers(), []);
  } finally {
    job.op.controller.abort();
    await drained;
  }
}

// These two nonzero lengths are constructed boundary cases, not captured
// production traffic. Poison the excess: it costs bandwidth but the helper
// already owns that interval and its valid file contents must survive.
for (const overlap of [0, 15_029, 30_308]) {
  test('a shortened 206 records exactly ' + overlap + ' excess body bytes with one attempt', async t => {
    await handoff(t, async ({ stream, cut, advance, cursor, f, job, pending, grants }) => {
      const start = cut + overlap - block;
      await advance(start - cursor);
      const chunk = Buffer.from(data.subarray(start, start + block));
      for (let i = cut - start; i < chunk.length; i++) chunk[i] ^= 0xff;
      stream.write(chunk);
      await pending;
      assert.ok(stream.destroyed);
      assert.equal(f.sent() + start + chunk.length, size + overlap);
      assert.equal(job.view().receivedBytes, size + overlap);
      assert.equal(job.view().resumedBytes, 0);
      assert.deepEqual(grants.counts(), [size + overlap]);
    });
  });
}

// Same 32 KiB cadence before the handoff. Moving the cut to the next
// predicted boundary would be perfect in one case but worse in the other.
// Report both costs, without making a future planner keep a specific cut.
for (const shift of [0, 4031]) {
  test('a late change of block alignment by ' + shift + ' bytes cannot change file progress', async t => {
    await handoff(t, async ({ stream, job, cut, advance, cursor, pending }) => {
      const endOfRead = offset => Math.ceil((offset + shift) / block) * block - shift;
      const end = endOfRead(cut);
      await advance(end - block - cursor);
      stream.write(data.subarray(end - block, end));
      await pending;
      assert.equal(job.view().receivedBytes, size + end - cut);
      const rounded = cursor + Math.ceil((cut - cursor) / block) * block;
      t.diagnostic(JSON.stringify({ shift, cursor, cut, extra: end - cut, rounded, projectedExtra: endOfRead(rounded) - rounded }));
    });
  });
}

test('after a loan, pausing while the last block waits for quota counts it once and resumes only the unwritten gap', async t => {
  await handoff(t, async ({ stream, cut, advance, cursor, f, job, pending, grants }) => {
    const gap = 8 * 1024;
    await advance(cut - gap - cursor);
    // Keep the monotonic clock fixed: no quota can accrue between the pull
    // and pause, even on a busy runner. The already completed islands remain.
    await f.center.configure({ limitKiBps: 1 });
    stream.write(data.subarray(cut - gap, cut - gap + block));
    await waitFor(() => job.view().receivedBytes === size - gap + block);
    assert.equal(job.view().bytes, size - gap);
    job.control('pause');
    await waitFor(() => job.view().pauseCheckpoint?.state === 'saved');
    assert.equal(job.view().pauseCheckpoint.bytes, size - gap);
    assert.deepEqual(grants.counts(), [size - gap]);
    const before = f.requests.length;
    await f.center.configure({ parallelism: 1, limitKiBps: 0 });
    job.control('resume');
    const result = await pending;
    assert.equal(result.resumedFrom, size - gap);
    assert.equal(f.requests.length, before + 1);
    const last = f.requests.at(-1);
    assert.deepEqual([last.start, last.end, last.guard], [cut - gap, cut, '"release1"']);
    assert.equal(job.view().receivedBytes, size + block);
    assert.deepEqual(grants.counts(), [size]);
  });
});
