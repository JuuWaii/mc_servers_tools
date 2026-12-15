// node --test tests/sources/transfer-handoff-bench.mjs
// All payloads and sockets are local. Server writes are not a wire counter:
// a write may still be buffered when the other side closes the socket.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixture, digest, MiB, data, waitFor, observeRates } from './transfer-fixture.mjs';

const KiB = 1024;
const size = 51_437_498;

// Observe without entering flowing mode or changing read sizes. A body may
// have been parsed before the promise callback runs. The downloader uses
// the IncomingMessage async iterator. Node can drain an invalid response
// internally, so a call to stream.read() alone does not prove consumption.
function observe(f, rows) {
  return async (address, options) => {
    const response = await f.requestImpl(address, options);
    const { stream, headers } = response;
    const start = Number(headers['content-range']?.match(/^bytes (\d+)-/)[1] ?? 0);
    const row = { start, end: start, parsed: stream.readableLength, last: 0 };
    rows.push(row);
    const { push, [Symbol.asyncIterator]: iterate } = stream;
    stream.push = function (chunk, ...rest) {
      if (chunk) row.parsed += chunk.length;
      return push.call(this, chunk, ...rest);
    };
    stream[Symbol.asyncIterator] = function () {
      const iter = iterate.call(this);
      const next = iter.next.bind(iter);
      iter.next = () => {
        const pending = next();
        pending.then(({ value, done }) => {
          if (done || options.signal.aborted) return;
          row.last = value.length;
          row.end += value.length;
        }, () => {});
        return pending;
      };
      return iter;
    };
    return response;
  };
}

function totals(rows, final) {
  let parsed = 0, pulled = 0, overlap = 0, covered = 0;
  for (const row of [...rows].sort((a, b) => a.start - b.start)) {
    parsed += row.parsed;
    const bytes = row.end - row.start;
    assert.ok(bytes <= row.parsed);
    pulled += bytes;
    if (!bytes) continue;
    if (final) assert.ok(row.start <= covered);
    overlap += Math.max(0, Math.min(row.end, covered) - row.start);
    covered = Math.max(covered, row.end);
  }
  if (final) assert.equal(covered, size);
  return { parsed, pulled, overlap };
}

const cases = [
  ['uniform-1', 1], ['uniform-2', 2], ['uniform-4', 4],
  ['skew-16', 4], ['skew-32', 4], ['skew-64', 4], ['skew-odd', 4],
  ['skew-2', 2], ['skew-split', 4], ['skew-phase', 4],
  ['2-to-4', 2], ['4-to-1', 4], ['1-to-4', 1],
  ['pause', 4], ['cap', 4], ['cap-pause', 4], ['reset', 4], ['changed', 4],
];

for (const [name, parallelism] of cases) {
  test(name, async t => {
    const cap = name.startsWith('cap');
    const skew = name.startsWith('skew') || ['2-to-4', '4-to-1', 'pause', 'changed'].includes(name);
    const chunkBytes = { 'skew-16': 16 * KiB, 'skew-64': 64 * KiB, 'skew-odd': 29_317 }[name] ?? 32 * KiB;
    const policy = i => {
      if (name === 'reset' && i === 0) return { cut: MiB, delay: 2 };
      if (name === 'changed' && i === 4) return { tag: '"different"' };
      if (!i && ['skew-split', 'skew-phase'].includes(name)) {
        let cursor = 0;
        return { delay: 20, chunkBytes, mapChunk(chunk, start) {
          // Preserve exactly the same contents, including when the donor is
          // coalesced differently by the peer after the handoff.
          let end = start + chunk.length;
          if (end > 3 * MiB && end < 9 * MiB) end -= (name === 'skew-split' ? 16384 : 4031);
          const out = data.subarray(cursor, end);
          cursor = end;
          return out;
        } };
      }
      if (skew && i === 0) return { delay: Math.round(chunkBytes / 1600), chunkBytes };
      return { delay: cap ? 0 : 1 };
    };
    const f = await fixture(t, { size, policy });
    await f.center.configure({ parallelism, limitKiBps: cap ? 12 * 1024 : 0 });
    const job = f.task();
    const grants = observeRates(t, f.center, [job]);
    const rows = [];
    const start = performance.now();
    const work = job.start({ requestImpl: observe(f, rows) });
    const settled = Promise.allSettled([work]);
    let pause;
    try {
      if (name.includes('-to-')) {
        await waitFor(() => job.view().bytes > MiB);
        await f.center.configure({ parallelism: name.endsWith('1') ? 1 : 4 });
      }
      if (name.endsWith('pause')) {
        await waitFor(() => cap ? job.view().bytes > MiB : f.requests.length > 4);
        job.control('pause');
        await waitFor(() => job.view().pauseCheckpoint?.state === 'saved');
        const durable = job.view().pauseCheckpoint.bytes;
        const { pulled, overlap } = totals(rows);
        pause = { durable, pulled, overlap, pending: pulled - overlap - durable };
        await f.center.configure({ parallelism: 2 });
        job.control('resume');
      }
      const result = await work;
      const ms = Math.round(performance.now() - start);
      const { receivedBytes, bytes, fallback, attempt } = job.view();
      const { parsed, pulled, overlap } = totals(rows, true);
      const [granted] = grants.counts();
      const sent = f.sent();
      const loan = skew && !pause && name !== '4-to-1' && name !== 'changed';
      const cut = loan ? Math.min(...f.requests.slice(4).map(row => row.start)) : undefined;
      t.diagnostic(JSON.stringify({ name, ms, peak: f.peak(), requests: f.requests.length, attempt, fallback,
        sent, parsed, pulled, receivedBytes, granted, bytes, overlap, pause, cut, lastDonorBlock: loan ? rows[0].last : undefined }));
      assert.equal(receivedBytes, pulled);
      assert.equal(bytes, size);
      assert.equal(pulled - size, overlap);
      assert.ok(parsed >= pulled && sent >= parsed);
      assert.ok(granted >= size && granted <= pulled);
      assert.equal(result.hashes.sha256, f.sha256);
      assert.equal(digest(await readFile(job.dest)), f.sha256);
      assert.deepEqual(await f.leftovers(), []);
      assert.equal(result.attempts, ['changed', 'reset'].includes(name) ? 2 : 1);
      if (pause) {
        assert.equal(result.resumedFrom, pause.durable);
        assert.ok(pause.pending >= 0);
        // With no further loans, only content already pulled but absent
        // from the durable checkpoint may need to arrive a second time.
        assert.equal(overlap, pause.pulled - pause.durable);
      }
      if (name === 'changed') {
        assert.equal(fallback, 'range');
        assert.ok(overlap > 0);
      } else {
        assert.equal(fallback, null);
        if (!pause) {
          assert.equal(granted, pulled);
          if (!loan) assert.equal(overlap, 0);
          else {
            assert.ok(f.requests.length > 4);
            assert.equal(overlap, rows[0].end - cut);
            assert.ok(overlap < rows[0].last);
          }
        }
      }
    } finally {
      job.op.controller.abort();
      await settled;
    }
  });
}
