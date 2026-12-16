import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { open, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { ERRORS } from '../../../backend/core/errors.js';
import { createApp } from '../../../backend/server/app.js';
import { EventBus } from '../../../backend/server/events.js';
import { rangeKey } from '../../../backend/sources/range-transfer.mjs';
import { transferFor } from '../../../backend/sources/transfer-center.mjs';
import { fixture, data, url, MiB } from '../transfer-fixture.mjs';

// Observe the real read after the OS has filled the buffer but before any
// digest sees it. A short first read rules out counting blocks or offsets.
async function observe(t, f, job, onRead) {
  const handle = await open(f.root, 'r');
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const { read, stat, sync } = proto;
  const task = transferFor(job.op.controller.signal);
  const samples = { reads: [], positions: [], snapshots: [] };
  let file;
  t.mock.method(proto, 'read', async function (buffer, offset, length, position) {
    if (task.status !== 'verifying') return read.apply(this, arguments);
    file ??= this;
    const result = await read.call(this, buffer, offset, position ? length : 13, position);
    samples.positions.push(position);
    samples.reads.push(result.bytesRead);
    samples.snapshots.push(job.view().verification);
    await onRead?.(file, position);
    return result;
  });
  t.mock.method(proto, 'stat', function (...args) {
    if (this === file) samples.final = job.view();
    return stat.apply(this, args);
  });
  t.mock.method(proto, 'sync', function (...args) {
    if (this === file) samples.publishing = job.view();
    return sync.apply(this, args);
  });
  return samples;
}

test('range verification covers resumed bytes once, separately from the network and publication', async t => {
  const f = await fixture(t);
  const job = f.task();
  const prefix = MiB + 3;
  const slot = await f.center.store.reserve(rangeKey(url, job.options, [job.op.kind, job.op.instanceId]));
  try {
    await writeFile(slot.path, data.subarray(0, prefix), { mode: 0o600 });
    await slot.checkpoint({ size: f.size, tag: '"release1"', kind: job.op.kind,
      parts: [{ start: 0, next: prefix, end: f.size }] });
  } finally { slot.release(); }

  let snapshot, compact, eventsAtStart;
  const events = [];
  const samples = await observe(t, f, job, (_, position) => {
    if (position === 13) {
      snapshot = job.view();
      compact = [...f.center.liveDownloads()];
      eventsAtStart = events.length;
      snapshot.verification.checkedBytes = -1;
    }
  });
  const result = await job.start({ onProgress: (...args) => events.push(args) });
  assert.equal(result.resumedFrom, prefix);
  assert.equal(f.sent(), f.size - prefix);
  assert.equal(snapshot.bytes, f.size);
  assert.equal(snapshot.total, f.size);
  assert.equal(snapshot.receivedBytes, f.size - prefix);
  assert.equal(snapshot.resumedBytes, prefix);
  assert.equal(snapshot.speed, 0);
  assert.equal(snapshot.meter, null);
  assert.equal(snapshot.connections, 0);
  assert.equal(snapshot.pausable, false);
  assert.equal(snapshot.cancellable, true);
  assert.deepEqual(compact, [{ state: 'verifying' }]);
  assert.equal(events.length, eventsAtStart);
  assert.equal(samples.reads[0], 13);
  let checkedBytes = 0;
  for (const [i, count] of samples.reads.entries()) {
    assert.equal(samples.positions[i], checkedBytes);
    assert.deepEqual(samples.snapshots[i], { checkedBytes, totalBytes: f.size });
    checkedBytes += count;
  }
  assert.equal(checkedBytes, f.size);
  assert.deepEqual(samples.final.verification, { checkedBytes, totalBytes: f.size });
  assert.equal(samples.final.state, 'verifying');
  assert.equal('verification' in samples.publishing, false);
  assert.equal('verification' in job.view(), false);
  assert.equal(job.view().receivedBytes, snapshot.receivedBytes);
  for (const algorithm of ['sha512', 'sha256', 'sha1', 'md5']) {
    assert.equal(result.hashes[algorithm], createHash(algorithm).update(data.subarray(0, f.size)).digest('hex'));
  }
  job.op.state = 'succeeded';
  assert.equal('verification' in f.center.takeHistoryReceipt(job.op), false);
  f.center.finish(job.op);
  assert.equal('verification' in job.view(), false);
});

for (const [scenario, code] of [
  ['cancel', 'CANCELED'], ['changed', 'PARTIAL_INVALID'], ['corrupt', 'HASH_MISMATCH'],
]) {
  test('verification cannot publish after ' + scenario + ' and clears its counter', async t => {
    const f = await fixture(t, { policy: () => ({ corrupt: scenario === 'corrupt' }) });
    const job = f.task();
    let cancelled;
    const samples = await observe(t, f, job, async (file, position) => {
      if (position !== 13) return;
      if (scenario === 'cancel') {
        job.op.controller.abort();
        cancelled = job.view();
      }
      // Change already-hashed data in place. The computed digest can still
      // match, so this must be caught by the same-handle identity recheck.
      if (scenario === 'changed') {
        await file.write(Buffer.from([101]), 0, 1, 0);
        await file.utimes(1, 1);
      }
    });
    await assert.rejects(job.start(), { code });
    assert.deepEqual(samples.snapshots[1], { checkedBytes: 13, totalBytes: f.size });
    if (scenario === 'cancel') {
      assert.equal(samples.reads.length, 2);
      assert.equal('verification' in cancelled, false);
    } else {
      assert.deepEqual(samples.final.verification, { checkedBytes: f.size, totalBytes: f.size });
      assert.equal(samples.final.state, 'verifying');
    }
    assert.equal(samples.publishing, undefined);
    assert.equal('verification' in job.view(), false);
    assert.equal(transferFor(job.op.controller.signal).verification, undefined);
    await assert.rejects(stat(job.dest), { code: 'ENOENT' });
    assert.deepEqual(await f.leftovers(), []);
  });
}

test('group totals never borrow an individual file verification cursor', async t => {
  const f = await fixture(t);
  const job = f.task(f.center, 'import.commit');
  transferFor(job.op.controller.signal).beginPack([{ size: f.size }, { size: 15 }]);
  const samples = await observe(t, f, job);
  await job.start();
  assert.ok(samples.snapshots.length > 1 && samples.snapshots.every(sample => sample === undefined));
  assert.equal(samples.final.pack.totalBytes, f.size + 15);
  assert.equal('verification' in samples.final, false);
});

test('single-stream retry rehashes only the prefix and never claims a full disk pass', async t => {
  const f = await fixture(t, { size: MiB });
  const job = f.task();
  const probe = await open(f.root, 'r');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const views = [];
  for (const method of ['read', 'sync']) {
    const native = proto[method];
    t.mock.method(proto, method, function (...args) {
      views.push(job.view());
      return native.apply(this, args);
    });
  }
  const result = await job.start({ adaptive: false, requestImpl: async (_, { headers }) => {
    if (!headers.range) return {
      status: 200, headers: { 'content-length': String(f.size) },
      stream: (async function* () {
        yield data.subarray(0, 13);
        throw Object.assign(new Error('reset'), { code: 'NETWORK_ERROR' });
      })(),
    };
    return {
      status: 206, headers: { 'content-range': 'bytes 13-' + (f.size - 1) + '/' + f.size },
      stream: [data.subarray(13, f.size)],
    };
  } });
  assert.equal(result.resumedFrom, 13);
  assert.equal(result.hashes.sha256, f.sha256);
  assert.deepEqual(views.map(row => row.state), ['downloading', 'verifying']);
  assert.ok(views.every(row => !('verification' in row)));
});

test('the live verification pair follows transfer read, instance and marketplace visibility', async t => {
  const f = await fixture(t);
  const job = f.task();
  const { server } = createApp({
    config: { dataDir: f.root, limits: { authFailuresPerMinute: 10 } },
    bus: new EventBus(),
    tokenStore: {
      verify(header) {
        const sessionId = header.slice(7);
        return { sessionId, instanceIds: [sessionId === 'other' ? 'B' : 'A'] };
      },
      hasScope: (session, scope) => scope === 'read' && session.sessionId !== 'denied',
    },
    services: {
      instances: { get: () => ({ name: 'test' }) },
      operations: { transfers: f.center },
      marketplaceAttempts: { assertOperationAccess(session) {
        if (session.sessionId === 'hidden') throw ERRORS.OPERATION_NOT_FOUND();
      } },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/v1/transfers';
  const results = {};
  await observe(t, f, job, async (_, position) => {
    if (position !== 13) return;
    for (const role of ['reader', 'other', 'hidden', 'denied', 'anonymous']) {
      const headers = role === 'anonymous' ? {} : { authorization: 'Bearer ' + role };
      const res = await fetch(endpoint, { headers });
      results[role] = { status: res.status, body: await res.json() };
    }
  });
  await job.start();
  assert.equal(results.reader.status, 200);
  const [row] = results.reader.body.items;
  assert.deepEqual(row.verification, { checkedBytes: 13, totalBytes: f.size });
  assert.equal(row.cancellable, false);
  assert.doesNotMatch(JSON.stringify(results), /private|not-for-display|https|\.part|release1|[0-9a-f]{64}/i);
  for (const role of ['other', 'hidden']) assert.deepEqual(results[role].body.items, []);
  assert.equal(results.denied.status, 403);
  assert.equal(results.anonymous.status, 401);
});
