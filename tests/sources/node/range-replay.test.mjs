// node --test tests/sources/node/range-replay.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { digest, fixture, MiB, observeRates, waitFor } from '../transfer-fixture.mjs';

const block = 32 * 1024;
const poisonOffset = 8 * 1024;

// Hold one HTTP response silent and feed each other connection a single
// block. Interrupt the silent socket only once the others have written part
// of their data and are all queued again in the real shared limiter.
async function interrupt(t, { lanes = 2, tag, retry, poison = false, coalesce, retryDelayMs = 2 }, check) {
  const f = await fixture(t, { size: lanes * 4 * MiB + 7, policy: index => {
    if (!index) return { stall: true };
    if (index >= lanes) return index === lanes ? retry ?? {} : {};
    return { tag, chunkBytes: coalesce ?? block, stopAfter: coalesce ?? block, mapChunk(chunk) {
      if (!poison) return chunk;
      const copy = Buffer.from(chunk);
      copy[poisonOffset] ^= 0xff;
      return copy;
    } };
  } });
  await f.center.configure({ parallelism: lanes, limitKiBps: 32 });
  const job = f.task();
  const grants = observeRates(t, f.center, [job]);
  const take = f.center.bandwidth.take.bind(f.center.bandwidth);
  let waiting = 0, silent, interrupted;
  t.mock.method(f.center.bandwidth, 'take', (...args) => {
    const grant = take(...args);
    if (typeof grant === 'number') return grant;
    waiting++;
    if (!interrupted && waiting === lanes - 1 && job.view().bytes > 0) {
      interrupted = job.view();
      silent.destroy(Object.assign(new Error('fixture'), { code: 'ECONNRESET' }));
    }
    return grant.finally(() => { waiting--; });
  });
  const done = job.start({ retryDelayMs, requestImpl: async (...args) => {
    const response = await f.requestImpl(...args);
    // Model a single large iterator read independently of TCP framing.
    if (coalesce && silent && !interrupted) {
      const chunks = [];
      let size = 0;
      for await (const chunk of response.stream) {
        chunks.push(chunk);
        size += chunk.length;
        if (size === coalesce) break;
      }
      return { ...response, stream: [Buffer.concat(chunks)] };
    }
    silent ??= response.stream;
    return response;
  } });
  const drained = Promise.allSettled([done]);
  try {
    await waitFor(() => job.view().attempt === 2);
    const { receivedBytes: pulled, bytes: written } = interrupted;
    assert.ok(pulled > written);
    assert.equal(job.view().resumedBytes, written);
    await check({ f, job, pulled, written, done, grants });
    assert.ok(!Object.hasOwn(job.view(), 'handoffOverlapBytes'), 'a reset or quota replay is not a loan');
    assert.ok(f.peak() <= lanes);
    assert.deepEqual(await f.leftovers(), []);
  } finally {
    job.op.controller.abort();
    await drained;
  }
}

for (const lanes of [2, 4]) {
  for (const weak of [false, true]) {
    test('paced HTTP reset: ' + lanes + ' lanes, ' + (weak ? 'weak validator control' : 'reuse pending bytes'), async t => {
      await interrupt(t, { lanes, tag: weak ? 'W/"release1"' : '"release1"' }, async ({ f, job, pulled, written, done, grants }) => {
        await f.center.configure({ limitKiBps: 0 });
        const result = await done;
        const extra = job.view().receivedBytes - f.size;
        const retry = f.requests.slice(lanes);
        const replay = weak ? pulled - written : 0;
        const recovered = job.view().retryWrittenBytes;
        assert.equal(recovered, weak ? undefined : pulled - written);
        t.diagnostic(JSON.stringify({ lanes, weak, pulled, written, extra, recovered: recovered ?? 0, sentExtra: f.sent() - f.size,
          grantExtra: grants.counts()[0] - f.size, attempts: result.attempts, peak: f.peak() }));
        assert.equal(extra, replay);
        // Some server writes may still be in socket buffers at cancellation.
        assert.equal(f.sent() - f.size, replay + (lanes - 1) * block - pulled);
        assert.equal(retry.length, lanes);
        assert.ok(retry.every(r => r.guard === '"release1"'));
        assert.equal(retry.reduce((n, r) => n + r.end - r.start, 0), f.size - pulled + replay);
        assert.deepEqual(grants.counts(), [f.size]);
        assert.equal(result.attempts, 2);
        assert.equal(result.resumedFrom, written);
        assert.equal(digest(await readFile(job.dest)), f.sha256);
      });
    });
  }
}

for (const action of ['pause', 'cancel']) {
  test(action + ' while spending held bytes cannot promote them to a durable checkpoint', async t => {
    await interrupt(t, {}, async ({ f, job, pulled, written, done, grants }) => {
      await waitFor(() => job.view().bytes > written);
      assert.equal(job.view().receivedBytes, pulled);
      assert.equal(f.requests.length, 2);
      if (action === 'cancel') {
        job.op.controller.abort();
        await assert.rejects(done, { code: 'CANCELED' });
        await assert.rejects(readFile(job.dest), { code: 'ENOENT' });
        assert.equal(f.requests.length, 2);
        return;
      }
      job.control('pause');
      await waitFor(() => job.view().pauseCheckpoint?.state === 'saved');
      const saved = job.view().pauseCheckpoint.bytes;
      assert.ok(saved > written && saved < pulled);
      assert.equal(job.view().retryWrittenBytes, saved - written);
      assert.equal(f.requests.length, 2);
      await f.center.configure({ limitKiBps: 0, parallelism: 1 });
      job.control('resume');
      const result = await done;
      assert.equal(result.resumedFrom, saved);
      assert.equal(f.requests.at(-1).start, f.requests[1].start + saved);
      assert.equal(job.view().receivedBytes, f.size + pulled - saved);
      assert.deepEqual(grants.counts(), [f.size]);
      assert.equal(digest(await readFile(job.dest)), f.sha256);
    });
  });
}

test('at most 64 KiB from an oversized read can survive per lane', async t => {
  await interrupt(t, { coalesce: 4 * block }, async ({ f, job, pulled, written, done, grants }) => {
    await f.center.configure({ limitKiBps: 0 });
    assert.equal((await done).hashes.sha256, f.sha256);
    assert.equal(pulled, 4 * block);
    assert.equal(job.view().receivedBytes, f.size + pulled - written - 65536);
    assert.equal(job.view().retryWrittenBytes, 65536);
    assert.deepEqual(grants.counts(), [f.size]);
  });
});

test('a parked retry keeps only disk-backed progress', async t => {
  await interrupt(t, { retryDelayMs: 1000 }, async ({ f, job, pulled, written, done }) => {
    await f.center.configure({ limitKiBps: 0 });
    assert.equal((await done).hashes.sha256, f.sha256);
    assert.equal(job.view().receivedBytes, f.size + pulled - written);
    assert.equal(job.view().retryWrittenBytes, undefined);
  });
});

test('recovered bytes remain subject to the pinned digest and cannot be published on corruption', async t => {
  await interrupt(t, { poison: true, coalesce: block }, async ({ f, job, pulled, written, done }) => {
    assert.ok(written <= poisonOffset && poisonOffset < pulled);
    await f.center.configure({ limitKiBps: 0 });
    await assert.rejects(done, { code: 'HASH_MISMATCH' });
    assert.equal(job.view().receivedBytes, f.size);
    await assert.rejects(readFile(job.dest), { code: 'ENOENT' });
  });
});

test('an ETag change on retry still discards every island before the clean GET', async t => {
  await interrupt(t, { retry: { tag: '"changed"' } }, async ({ f, job, pulled, done }) => {
    await f.center.configure({ limitKiBps: 0 });
    const result = await done;
    assert.equal(result.attempts, 3);
    assert.equal(result.resumedFrom, 0);
    assert.equal(job.view().fallback, 'network'); // third attempt is always serial
    assert.equal(job.view().receivedBytes, pulled + f.size);
    assert.equal(f.requests[2].guard, '"release1"');
    assert.equal(f.requests[3].range, undefined);
    assert.equal(digest(await readFile(job.dest)), f.sha256);
  });
});
