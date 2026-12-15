// Replay downloaded body chunks at the point an idle worker receives part
// of a moving range. This measures bytes, not wall time or CDN throughput.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const prior = '7a73560ebc3d9748da4918297e5a65eeb4bdfbb9';
if (process.argv.includes('--baseline')) {
  // Load both pre-alignment modules together. Never rewrite the checkout.
  const modules = new Map(['range-balance', 'range-transfer'].map(name => {
    const path = 'backend/sources/' + name + '.mjs';
    return [new URL('../../../' + path, import.meta.url).href,
      execFileSync('git', ['show', prior + ':' + path], { encoding: 'utf8' })];
  }));
  registerHooks({ load(url, context, next) {
    return modules.has(url) ? { shortCircuit: true, format: 'module', source: modules.get(url) } : next(url, context);
  } });
}
const { data, digest, fixture, observeRates, waitFor } = await import('../transfer-fixture.mjs');
const paper = 51_437_498;
const mojang = 56_880_250;
const cases = [
  ['small', paper, 7209, [8192]],
  ['tls', paper, 15381, [16384]],
  ['offset', mojang, 15872, [16384]],
  ['wide', mojang, 28537, [32768]],
  ...[8192, 16384, 32768].flatMap(block => [0.2, 0.45, 0.65, 0.9].map((fraction, i) =>
    ['part-' + block + '-' + i, i % 2 ? paper : mojang, Math.floor(fraction * block), [block]])),
  ['joined', paper, 14816, [16384, 32768, 49152, 16384]],
  ['moving', mojang, 23914, [13991, 32768, 4096, 7405, 21541, 7337, 3861]],
  ['changed', paper, 15806, [16384], [23731, 6815]],
  ['coalesce', paper, Math.floor(0.45 * 16384), [16384], [32768]],
  ['shrink', paper, Math.floor(0.45 * 16384), [16384], [6144]],
  ['burst', paper, Math.floor(0.45 * 16384), [16384], [24576]],
  ['handoff-jitter', mojang, 28537, [32768], [13577, 4096, 8192, 2374, 11634]],
  ['recovered', mojang, 14803, [4096, 11237, 5214, 929, 1933, 20520, 32768, 7026, 17563, 1337, 12745, 10749], [16384]],
];

let total = 0;
for (const [name, size, first, pattern, changed] of cases) {
  test(name, async t => {
    const f = await fixture(t, { size });
    await f.center.configure({ parallelism: 4 });
    const job = f.task();
    const grants = observeRates(t, f.center, [job]);
    const stream = new PassThrough();
    let end, now = 0, cursor = 0;
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(performance, 'now', () => now);
    const pending = job.start({ requestImpl: async (address, options) => {
      if (end) return f.requestImpl(address, options);
      end = 1 + Number(options.headers.range.match(/^bytes=0-(\d+)$/)[1]);
      return { status: 206, stream, headers: { etag: '"release1"', 'content-length': String(end),
        'content-range': 'bytes 0-' + (end - 1) + '/' + size } };
    } });
    const drained = Promise.allSettled([pending]);
    async function push(bytes) {
      const goal = job.view().bytes + bytes;
      stream.write(data.subarray(cursor, cursor + bytes));
      cursor += bytes;
      const deadline = Date.now() + 5000;
      while (job.view().bytes !== goal) {
        assert.ok(Date.now() < deadline, 'stalled donor write');
        await yieldTurn();
      }
    }
    try {
      // All workers except the first use real loopback HTTP. Reproduce
      // partial first reads, then roughly 1.19 MB of paced body reads.
      await waitFor(() => f.requests.length === 3 && job.view().connections === 1);
      now = 250;
      t.mock.timers.tick(250);
      await push(first);
      const count = Math.floor(1_190_000 / (pattern.reduce((a, b) => a + b) / pattern.length));
      for (let i = 0; i < count; i++) {
        now = 250 + (i + 1) * 1200 / count;
        await push(pattern[i % pattern.length]);
      }
      now = 1500;
      t.mock.timers.tick(1250);
      await waitFor(() => f.requests.length > 3 && job.view().connections === 1);
      const helpers = f.requests.slice(3).sort((a, b) => a.start - b.start);
      const cut = helpers[0].start;
      assert.ok(cursor < cut && cut < end);
      assert.equal(helpers.at(-1).end, end);
      assert.ok(helpers.every((r, i) => r.guard === '"release1"' && (!i || helpers[i - 1].end === r.start)));

      // Change the cadence only after the cut in the reversal cases. If
      // the donor writes into any helper's range, the digest must fail.
      const rest = changed ?? pattern;
      let index = changed ? 0 : count;
      while (cursor < cut) {
        const length = rest[index++ % rest.length];
        if (cursor + length < cut) await push(length);
        else {
          const last = Buffer.from(data.subarray(cursor, cursor + length));
          for (let i = cut - cursor; i < last.length; i++) last[i] ^= 0xff;
          cursor += length;
          stream.write(last);
        }
      }
      const result = await pending;
      const extra = cursor - cut;
      assert.equal(result.attempts, 1);
      assert.equal(job.view().fallback, null);
      assert.equal(job.view().bytes, size);
      assert.equal(job.view().receivedBytes, size + extra);
      assert.equal(job.view().handoffOverlapBytes ?? 0, extra);
      assert.equal(job.view().reassignedSegments, helpers.length);
      assert.deepEqual(grants.counts(), [size + extra]);
      assert.equal(f.sent() + cursor, size + extra);
      assert.equal(result.hashes.sha256, f.sha256);
      assert.equal(digest(await readFile(job.dest)), f.sha256);
      assert.deepEqual(await f.leftovers(), []);
      console.log(JSON.stringify({ name, size, cut, extra, requests: f.requests.length + 1 }));
      total += extra;
    } finally {
      job.op.controller.abort();
      await drained;
    }
  });
}
test.after(() => console.log(JSON.stringify({ cases: cases.length, total })));
