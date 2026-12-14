import test from 'node:test';
import assert from 'node:assert/strict';
import { followSegments, forgetSegments, segmentSnapshot } from '../../../backend/sources/range-progress.mjs';
import { fixture, waitFor, MiB } from '../transfer-fixture.mjs';

function check(row) {
  assert.ok(row.segments && row.segments.length >= 2 && row.segments.length <= 24);
  assert.equal(row.segments.reduce((s, r) => s + r.size, 0), row.total);
  assert.equal(row.segments.reduce((s, r) => s + r.bytes, 0), row.bytes);
  assert.ok(row.segments.filter(r => r.active).length <= row.connections);
  for (const r of row.segments) {
    assert.deepEqual(Object.keys(r).sort(), ['active', 'bytes', 'size']);
    assert.ok(r.size > 0 && r.bytes >= 0 && r.bytes <= r.size);
    assert.equal(typeof r.active, 'boolean');
    if (r.bytes === r.size) assert.equal(r.active, false);
  }
  assert.doesNotMatch(JSON.stringify(row), /https|private|ticket|etag|writing|\/Users\//i);
}

test('task snapshots follow live workers and keep a fixed, detached picture across a pause', async t => {
  const f = await fixture(t, { size: 17 * MiB + 11, delay: 4 });
  await f.center.configure({ parallelism: 4 });
  const file = f.task();
  const done = file.start();
  await waitFor(() => {
    const r = file.view();
    return r.bytes > 512 * 1024 && r.segments?.filter(p => p.active).length === 4;
  });
  const before = file.view();
  check(before);
  before.segments[0].size = -1;
  check(file.view());
  file.control('pause');
  const paused = file.view();
  check(paused);
  assert.equal(paused.state, 'paused');
  assert.ok(paused.segments.every(p => !p.active));
  const saved = structuredClone(paused.segments);
  paused.segments[0].bytes = -1;
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.deepEqual(file.view().segments, saved);
  file.control('resume');
  await waitFor(() => file.view().segments?.some(p => p.active));
  check(file.view());
  const result = await done;
  assert.ok(result.resumedFrom >= paused.bytes);
  assert.equal(result.hashes.sha256, f.sha256);
  assert.equal('segments' in file.view(), false);
  assert.deepEqual(await f.leftovers(), []);
});

test('a serial request, a full response to Range and a small file never report a fake split', async t => {
  for (const item of [{ lanes: 1 }, { full: true }, { size: 2 * MiB }]) {
    const f = await fixture(t, { size: item.size, delay: 3, policy: () => ({ full: item.full }) });
    await f.center.configure({ parallelism: item.lanes ?? 4 });
    const file = f.task();
    const done = file.start();
    await waitFor(() => file.view().bytes > 0);
    assert.equal('segments' in file.view(), false);
    assert.equal((await done).hashes.sha256, f.sha256);
    assert.equal('segments' in file.view(), false);
  }
});

test('live handoffs change widths without inventing progress or leaking a cursor', () => {
  const owner = { start: 0, next: 2, end: 8, remote: 'hidden' };
  const tail = { start: 8, next: 12, end: 12 };
  const parts = [owner, tail], assigned = new Set([owner]);
  const session = { reservation: {}, total: 12 };
  followSegments(session, parts, assigned);
  const first = segmentSnapshot(session, 6);
  assert.deepEqual(first, [{ size: 8, bytes: 2, active: true }, { size: 4, bytes: 4, active: false }]);
  owner.end = 5;
  parts.splice(1, 0, { start: 5, next: 5, end: 8 });
  const second = segmentSnapshot(session, 6);
  assert.deepEqual(second.map(s => [s.bytes, s.size, s.active]), [[2, 5, true], [0, 3, false], [4, 4, false]]);
  assert.equal(first[0].size, 8);
  assert.equal(segmentSnapshot(session, 5), undefined);
  tail.start++;
  assert.equal(segmentSnapshot(session, 6), undefined);
  tail.start--;
  session.fallback = 'range';
  assert.equal(segmentSnapshot(session, 6), undefined);
  session.fallback = null;
  forgetSegments(session);
  assert.equal(segmentSnapshot(session, 6), undefined);
});
