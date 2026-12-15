// node --test tests/sources/node/manual-reconnect.test.mjs
import assert from 'node:assert/strict';
import { open, readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fixture, waitFor, MiB, data, digest, observeRates } from '../transfer-fixture.mjs';

const prefix = 256 * 1024;
const conflict = (f, job, revision) => assert.throws(() => f.center.reconnect(job.op.id, revision),
  { code: 'CONFLICT', status: 409 });
const hidden = row => assert.ok(!Object.hasOwn(row, 'reconnectRevision'));
const offer = job => {
  const { reconnectRevision: revision } = job.view();
  assert.ok(Number.isSafeInteger(revision) && revision > 0);
  return revision;
};

// Advance only the in-memory age measurement. No real service or external
// DNS. The HTTP body, range checks, checkpoint, final hash and file are real.
function clock(t) {
  let ms = 100;
  t.mock.method(performance, 'now', () => ms);
  t.mock.timers.enable({ apis: ['setInterval'] });
  return n => { ms += n; };
}

async function stalled(t, { first = {}, later = () => ({}), kind = 'core.install', lanes = 2,
  changeResponse, allowedHosts, size = 8 * MiB } = {}) {
  const advance = clock(t);
  const f = await fixture(t, { size, policy: i => !i ? { stopAfter: prefix, ...first } : later(i) });
  if (lanes !== 2) await f.center.configure({ parallelism: lanes });
  const job = f.task(f.center, kind);
  const requestImpl = async (...args) => {
    const response = await f.requestImpl(...args);
    changeResponse?.(response, f.requests.length - 1);
    return response;
  };
  const done = job.start({ requestImpl, allowedHosts: allowedHosts ?? job.options.allowedHosts });
  done.catch(() => {});
  t.after(async () => { job.op.controller.abort(); await done.catch(() => {}); });
  const single = lanes === 1 || first.full;
  const written = single ? 0 : size / 2;
  await waitFor(() => job.view().connections === 1 && job.view().bytes === written + (first.stopAfter ?? prefix));
  hidden(job.view());
  advance(9999);
  hidden(job.view());
  advance(1);
  return { f, job, done, advance };
}

test('real HTTP: explicit 2 → 1 capped Java handover reuses the exact hole before unclaimed work', async t => {
  const f = await fixture(t, { size: 32 * MiB + 37, policy: n => n === 0 ? { stopAfter: prefix } : {} });
  await f.center.configure({ limitKiBps: 16 * 1024 });
  const job = f.task(f.center, 'runtime.library.install', null);
  const grants = observeRates(t, f.center, [job]);
  const started = performance.now();
  const second = Promise.withResolvers();
  const done = job.start({ requestImpl: async (...args) => {
    const response = await f.requestImpl(...args);
    if (f.requests.length === 2) await second.promise;
    return response;
  } });
  try {
    await waitFor(() => f.requests.length === 2);
    await f.center.configure({ parallelism: 1 });
    second.resolve();
    await waitFor(() => job.view().connections === 1 && job.view().segments[1].bytes === job.view().segments[1].size);
    const first = job.view();
    assert.deepEqual(first.liveParallelism, { target: 1, pending: 2 });
    hidden(first);
    const now = performance.now.bind(performance);
    t.mock.method(performance, 'now', () => now() + 10_000);
    const revision = offer(job);
    assert.equal(f.requests.length, 2);
    assert.equal(offer(job), revision);
    assert.equal(job.view().manualRestarts, undefined);
    hidden([...f.center.liveDownloads()][0]);
    for (const stale of [0, revision + 1, String(revision), undefined]) conflict(f, job, stale);
    assert.throws(() => f.center.reconnect('missing', revision), { code: 'OPERATION_NOT_FOUND', status: 404 });
    const at = now();
    const receipt = f.center.reconnect(job.op.id, revision);
    hidden(receipt);
    assert.equal(receipt.manualRestarts, 1);
    conflict(f, job, revision);
    const compact = [...f.center.liveDownloads()][0];
    hidden(compact);
    assert.ok(!Object.hasOwn(compact, 'manualRestarts'));
    await waitFor(() => f.requests.length >= 3);
    const handoverMs = Math.round(now() - at);
    const result = await done;
    assert.equal(result.attempts, 1);
    assert.equal(f.requests.length, 5);
    assert.deepEqual(f.requests.slice(2).map(r => [r.start, r.end, r.guard, r.active]), [
      [prefix, f.requests[0].end, '"release1"', 0],
      [f.requests[1].end, Math.floor(f.size * 3 / 4), '"release1"', 0],
      [Math.floor(f.size * 3 / 4), f.size, '"release1"', 0],
    ]);
    assert.equal(f.peak(), 2);
    assert.equal(f.sent(), f.size);
    assert.deepEqual(grants.counts(), [f.size]);
    assert.equal(f.center.bandwidth.limitKiBps, 16 * 1024);
    assert.equal(digest(await readFile(job.dest)), f.sha256);
    assert.deepEqual(await f.leftovers(), []);
    job.op.state = 'succeeded';
    f.center.finish(job.op);
    const final = job.view();
    hidden(final);
    assert.equal(final.receivedBytes, f.size);
    assert.equal(final.manualRestarts, 1);
    assert.equal(final.slowRestarts, undefined);
    conflict(f, job, revision);
    t.diagnostic(JSON.stringify({ handoverMs, elapsedMs: Math.round(now() - started), sent: f.sent(), peak: f.peak() }));
  } finally {
    second.resolve();
    job.op.controller.abort();
    await done.catch(() => {});
  }
});

test('two responses draining after a downshift stay ineligible, as does a rate-limited retry', async t => {
  const advance = clock(t);
  const f = await fixture(t, { size: 8 * MiB, policy: i => i === 2 ? { status: 429 } : { stopAfter: prefix } });
  const job = f.task();
  const streams = [];
  const done = job.start({ requestImpl: async (...args) => {
    const response = await f.requestImpl(...args);
    streams.push(response.stream);
    return response;
  } });
  try {
    await waitFor(() => job.view().bytes === 2 * prefix);
    advance(10_000);
    await f.center.configure({ parallelism: 1 });
    assert.equal(job.view().connections, 2);
    hidden(job.view());
    streams[0].destroy(Object.assign(new Error('fixture'), { code: 'ECONNRESET' }));
    await waitFor(() => job.view().bytes === 3 * prefix);
    assert.equal(job.view().connections, 1);
    assert.equal(job.view().fallback, 'limit');
    assert.equal(f.requests[3].guard, '"release1"');
    advance(10_000);
    hidden(job.view());
    conflict(f, job, 1);
  } finally {
    job.op.controller.abort();
    await assert.rejects(done, { code: 'CANCELED' });
  }
  assert.deepEqual(await f.leftovers(), []);
});

test('the offer belongs to the validated response, never to the next lease or a paused operation', async t => {
  const { f, job, advance, done } = await stalled(t, { later: i => i === 2 ? { stopAfter: prefix } : {} });
  const first = offer(job);
  job.control('pause');
  hidden(job.view());
  conflict(f, job, first);
  await waitFor(() => job.view().pauseCheckpoint?.state === 'saved');
  job.control('resume');
  await waitFor(() => job.view().bytes === 4 * MiB + 2 * prefix);
  hidden(job.view());
  advance(10_000);
  const second = offer(job);
  assert.notEqual(second, first);
  conflict(f, job, first);
  await f.center.configure({ parallelism: 1 });
  conflict(f, job, second);
  const current = offer(job);
  for (const [object, key, value] of [[job.op, 'cancellable', false], [job.op, 'committing', true], [f.center, 'closing', true]]) {
    const original = object[key];
    object[key] = value;
    hidden(job.view());
    conflict(f, job, current);
    object[key] = original;
  }
  f.center.reconnect(job.op.id, current);
  assert.equal((await done).attempts, 1);
  assert.equal(f.requests[3].start, 2 * prefix);
  assert.equal(f.sent(), f.size);
});

test('no offer for serial, fallback, weak/unknown identity, local multi-file work or a short tail', async t => {
  for (const [name, setup] of Object.entries({
    serial: { lanes: 1 }, fallback: { first: { full: true } },
    weak: { first: { tag: 'W/"release1"' } },
    unknownLength: { changeResponse: (r, i) => { if (!i) delete r.headers['content-length']; } },
    pack: { kind: 'import.commit' }, installer: { kind: 'core.installer.install' },
    small: { first: { stopAfter: 2 * MiB + 65536 } },
  })) await t.test(name, async t => {
    const { f, job, done } = await stalled(t, setup);
    hidden(job.view());
    conflict(f, job, 1);
    job.op.controller.abort();
    await assert.rejects(done, { code: 'CANCELED' });
    assert.deepEqual(await f.leftovers(), []);
  });
});

test('changed or refused response never starts over or publishes; an integrity failure discards corrupt data', async t => {
  for (const [name, response, expected = 'RANGE_INVALID'] of [
    ['ignored Range', { full: true }], ['changed ETag', { tag: '"changed"' }],
    ['weak ETag', { tag: 'W/"release1"' }], ['wrong offset', { invalid: true }],
    ['unsatisfiable', { status: 416 }], ['forbidden', { status: 403 }, 'HTTP_ERROR'],
    ['no length', {}], ['wrong length', {}, 'SIZE_MISMATCH'], ['wrong hash', { corrupt: true }, 'HASH_MISMATCH'],
  ]) await t.test(name, async t => {
    const { f, job, done } = await stalled(t, { later: i => i === 2 ? response : {},
      changeResponse: (r, i) => {
        if (i === 2 && name === 'no length') delete r.headers['content-length'];
        if (i === 2 && name === 'wrong length') r.headers['content-length'] = '1';
      } });
    const before = job.view();
    f.center.reconnect(job.op.id, offer(job));
    await assert.rejects(done, { code: expected });
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[2].range, 'bytes=' + prefix + '-' + (4 * MiB - 1));
    assert.equal(f.requests[2].guard, '"release1"');
    assert.equal(job.view().manualRestarts, 1);
    assert.equal(job.view().fallback, null);
    await assert.rejects(readFile(job.dest), { code: 'ENOENT' });
    if (response.corrupt) assert.deepEqual(await f.leftovers(), []);
    else {
      const { items } = await f.center.listPartials();
      assert.deepEqual(items.map(item => item.bytes), [before.bytes]);
      assert.equal(job.view().receivedBytes, before.bytes);
      const next = f.task();
      const recovered = await next.start();
      assert.equal(recovered.resumedFrom, before.bytes);
      assert.equal(f.requests[3].start, prefix);
      assert.equal(recovered.hashes.sha256, f.sha256);
      assert.deepEqual(await f.leftovers(), []);
    }
  });
});

test('even a permitted redirect cannot move a manual range to another origin with the same ETag', async t => {
  const { f, job, done } = await stalled(t, {
    allowedHosts: ['piston-data.mojang.com', 'launcher.mojang.com'],
    later: i => i === 2 ? { status: 302 } : {},
    changeResponse: (response, i) => {
      if (i === 2) response.headers.location = 'https://launcher.mojang.com/alternate?sig=private';
    },
  });
  f.center.reconnect(job.op.id, offer(job));
  await assert.rejects(done, { code: 'RANGE_INVALID' });
  assert.equal(f.requests.length, 4);
  assert.equal(job.view().receivedBytes, 4 * MiB + prefix);
  assert.ok(!JSON.stringify(job.view()).includes('private'));
  assert.deepEqual((await f.center.listPartials()).items.map(i => i.bytes), [4 * MiB + prefix]);
});

for (const fail of [false, true]) {
  test('a click cannot interrupt a grant or an in-flight write: ' + (fail ? 'ENOSPC survives' : 'exact later cursor'), async t => {
    let lane;
    const { f, job, done } = await stalled(t, { changeResponse: (response, i) => {
      if (i) return;
      const source = response.stream;
      lane = response.stream = source.pipe(new PassThrough());
      lane.once('close', () => source.destroy());
    } });
    const revision = offer(job);
    const grant = Promise.withResolvers(), commit = Promise.withResolvers();
    let pacing = false, writing = false;
    const take = f.center.bandwidth.take.bind(f.center.bandwidth);
    t.mock.method(f.center.bandwidth, 'take', async (...args) => {
      pacing = true;
      await grant.promise;
      return take(...args);
    });
    const dir = await open(f.root, 'r');
    const proto = Object.getPrototypeOf(dir);
    await dir.close();
    const write = proto.write;
    t.mock.method(proto, 'write', async function (...args) {
      if (args[3] === prefix) {
        writing = true;
        await commit.promise;
        if (fail) throw Object.assign(new Error('local failure'), { code: 'ENOSPC' });
      }
      return write.apply(this, args);
    });
    try {
      lane.write(data.subarray(prefix, prefix * 2));
      await waitFor(() => pacing);
      hidden(job.view());
      conflict(f, job, revision);
      assert.equal(lane.destroyed, false);
      grant.resolve();
      await waitFor(() => writing);
      hidden(job.view());
      conflict(f, job, revision);
      assert.equal(lane.destroyed, false);
      commit.resolve();
      if (fail) {
        await assert.rejects(done, { code: 'ENOSPC' });
        assert.equal(job.view().manualRestarts, undefined);
        assert.equal(f.requests.length, 2);
        assert.deepEqual((await f.center.listPartials()).items.map(i => i.bytes), [4 * MiB + prefix]);
      } else {
        await waitFor(() => job.view().bytes === 4 * MiB + prefix * 2);
        assert.equal(f.requests.length, 2);
        f.center.reconnect(job.op.id, offer(job));
        assert.equal((await done).attempts, 1);
        assert.equal(f.requests[2].start, 2 * prefix);
        assert.equal(job.view().receivedBytes, f.size);
        assert.equal(digest(await readFile(job.dest)), f.sha256);
      }
    } finally {
      grant.resolve();
      commit.resolve();
    }
  });
}

test('an earlier retry, manual handover and a 429 share the original attempt budget and cooldown', async t => {
  const advance = clock(t);
  const f = await fixture(t, { size: 8 * MiB, policy: i => {
    if (i === 0) return { status: 408 };
    if (i === 1) return { stopAfter: prefix };
    return i === 3 ? { status: 429, after: '1' } : {};
  } });
  const job = f.task();
  const done = job.start();
  try {
    await waitFor(() => job.view().connections === 1 && job.view().bytes === 4 * MiB + prefix);
    assert.equal(job.view().attempt, 2);
    advance(10_000);
    const revision = offer(job);
    const start = process.hrtime.bigint();
    f.center.reconnect(job.op.id, revision);
    await waitFor(() => job.view().retryReason === 'rate-limit');
    hidden(job.view());
    conflict(f, job, revision);
    assert.equal(job.view().attempt, 3);
    assert.equal(job.view().fallback, 'limit');
    job.control('pause');
    job.control('resume');
    assert.equal((await done).attempts, 3);
    assert.ok(process.hrtime.bigint() - start >= 1_000_000_000n);
    assert.equal(f.requests.length, 5);
    assert.equal(f.requests[4].start, prefix);
    assert.equal(f.requests[4].guard, '"release1"');
    assert.equal(job.view().manualRestarts, 1);
    assert.equal(f.sent(), f.size);
    assert.deepEqual(await f.leftovers(), []);
  } finally {
    job.op.controller.abort();
    await done.catch(() => {});
  }
});

for (const action of ['cancel', 'shutdown', 'pause', 'pause-then-200']) {
  test(action + ' in the same turn wins before the replacement GET', async t => {
    const { f, job, done } = await stalled(t, { later: i => i === 2 ? { full: action === 'pause-then-200' } : {} });
    const revision = offer(job);
    f.center.reconnect(job.op.id, revision);
    if (action.startsWith('pause')) {
      job.control('pause');
      await waitFor(() => job.view().pauseCheckpoint?.state === 'saved');
      assert.equal(job.view().pauseCheckpoint.bytes, 4 * MiB + prefix);
      assert.equal(f.requests.length, 2);
      job.control('resume');
      if (action === 'pause') {
        assert.equal((await done).hashes.sha256, f.sha256);
        assert.equal(f.sent(), f.size);
      } else await assert.rejects(done, { code: 'RANGE_INVALID' });
      assert.equal(f.requests.length, 3);
    } else {
      f.center.closing = action === 'shutdown';
      job.op.controller.abort();
      await assert.rejects(done, { code: 'CANCELED' });
      assert.equal(f.requests.length, 2);
    }
    conflict(f, job, revision);
    if (action === 'shutdown' || action === 'pause-then-200') {
      assert.deepEqual((await f.center.listPartials()).items.map(i => i.bytes), [4 * MiB + prefix]);
    } else assert.deepEqual(await f.leftovers(), []);
  });
}
