// Run explicitly with node tests/sources/transfer-live-bench.mjs.
// Real loopback HTTP and disk writes, a paced source, no external traffic.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { digest, fixture, MiB, waitFor } from './transfer-fixture.mjs';

async function sample(t, target) {
  const f = await fixture(t, { size: 128 * MiB, delay: 3 });
  await f.center.configure({ parallelism: 2 });
  const file = f.task();
  const start = performance.now();
  const work = file.start();
  const settled = Promise.allSettled([work]);
  try {
    await waitFor(() => file.view().bytes >= 4 * MiB);
    const before = file.view();
    assert.equal(before.connections, 2);
    assert.ok(before.liveParallelism?.pending >= 2);
    // Persist the same two-connection preference on the control run so
    // both runs include the configuration write, without a new operation.
    await f.center.configure({ parallelism: target });
    await waitFor(() => file.view().connections === target);
    const changed = file.view();
    assert.equal(changed.liveParallelism.target, target);
    const result = await work;
    const elapsedMs = Math.round(performance.now() - start);
    assert.equal(result.hashes.sha256, f.sha256);
    assert.equal(digest(await readFile(file.dest)), f.sha256);
    assert.equal(f.sent(), f.size);
    assert.equal(file.view().receivedBytes, f.size);
    assert.equal(f.peak(), target);
    let cursor = 0;
    for (const req of [...f.requests].sort((a, b) => a.start - b.start)) {
      assert.equal(req.start, cursor);
      assert.ok(req.end > req.start);
      if (cursor) assert.equal(req.guard, '"release1"');
      cursor = req.end;
    }
    assert.equal(cursor, f.size);
    assert.deepEqual(await f.leftovers(), []);
    return { target, elapsedMs, switchedAtBytes: before.bytes, receivedBytes: f.sent(), requests: f.requests.length };
  } finally {
    if (file.view().state === 'downloading') file.op.controller.abort();
    await settled;
  }
}

test('live range preference on a per-connection paced origin', async t => {
  const runs = [];
  for (const target of [2, 4, 4, 2, 2, 4]) {
    await t.test('2 → ' + target, async part => {
      const row = await sample(part, target);
      part.diagnostic(JSON.stringify(row));
      runs.push(row);
    });
  }
  assert.equal(runs.length, 6);
  const median = target => runs.filter(row => row.target === target)
    .map(row => row.elapsedMs).sort((a, b) => a - b)[1];
  // Report timing without making correctness depend on the host's load.
  t.diagnostic(JSON.stringify({ medianMs: { unchanged: median(2), changed: median(4) } }));
});
