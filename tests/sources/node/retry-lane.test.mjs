import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { capacity, runOperation, numberWaitingTransfers } from '../../../backend/sources/operations.mjs';
import { retryAfter } from '../../../backend/sources/http.mjs';
import { fixture, waitFor, MiB } from '../transfer-fixture.mjs';

// The real source queue and transfer center, with in-memory operation records.
// Never leave a gate, a parked worker or a timer alive on failed assertions.
function operations(t, f) {
  const jobs = [];
  const services = { operations: {
    create({ kind, instanceId }) {
      const file = f.task(f.center, kind, instanceId);
      jobs.push(file);
      return file.op;
    },
    start(op, run) {
      op.done = Promise.resolve().then(() => run({ signal: op.controller.signal }))
        .then(value => { op.state = 'succeeded'; return value; }, error => {
          op.state = op.controller.signal.aborted ? 'cancelled' : 'failed';
          throw error;
        }).finally(() => f.center.finish(op));
      op.done.catch(() => {});
    },
  } };
  t.after(async () => {
    for (const { op } of jobs) op.controller.abort();
    await Promise.allSettled(jobs.map(file => file.op.done));
    assert.deepEqual(capacity(), { active: 0, pending: 0, queued: 0, maxActive: 2, maxQueue: 16 });
  });
  return (options = {}, run) => {
    let file;
    runOperation({ services, instanceId: 'test-' + jobs.length, kind: 'core.install', remoteFile: true,
      run: context => run ? run(context) : file.start(options) });
    file = jobs.at(-1);
    return file;
  };
}

function hidden(view) {
  assert.equal(Object.hasOwn(view, 'retryInMs'), false);
  assert.equal(Object.hasOwn(view, 'retryReason'), false);
}

async function bothPermits(center) {
  const deadline = AbortSignal.timeout(600);
  await center.acquire(deadline);
  try {
    await center.acquire(deadline);
    center.release();
  } finally { center.release(); }
}

test('429 and 503 park both workers and file permits, then join behind the existing 16 operations', async t => {
  const times = [];
  const f = await fixture(t, { policy(index) {
    times.push(performance.now());
    return index < 2 ? { status: index ? 503 : 429, after: '1' } : {};
  } });
  await f.center.configure({ parallelism: 1 });
  const start = operations(t, f);
  const a = start();
  await waitFor(() => a.view().retryInMs > 0);
  const b = start({ adaptive: false });
  await waitFor(() => b.view().retryInMs > 0);
  const initial = a.view().retryInMs;
  assert.equal(capacity().active, 0);
  await bothPermits(f.center);
  for (const [job, reason] of [[a, 'rate-limit'], [b, 'unavailable']]) {
    const row = job.view();
    assert.equal(row.state, 'retrying');
    assert.equal(row.attempt, 2);
    assert.equal(row.connections, 0);
    assert.equal(row.retryReason, reason);
    assert.ok(Number.isInteger(row.retryInMs) && row.retryInMs > 0 && row.retryInMs <= 1000);
    assert.doesNotMatch(JSON.stringify(row), /private|mojang|https|retryAt|until|error.detail/);
    job.control('pause');
    hidden(job.view());
    job.control('resume');
  }
  await sleep(35);
  assert.ok(a.view().retryInMs < initial);
  assert.equal(times.length, 2);
  const order = [];
  const gate = Promise.withResolvers();
  const blockers = Array.from({ length: 16 }, (_, i) => start({}, async ({ signal }) => {
    order.push(i);
    if (i < 2) {
      signal.addEventListener('abort', gate.resolve, { once: true });
      await gate.promise;
    }
  }));
  await waitFor(() => capacity().queued === 14);
  assert.throws(() => start(), { code: 'OPERATION_QUEUE_FULL' });
  await waitFor(() => capacity().queued === 16);
  const list = f.center.list();
  numberWaitingTransfers(f.center, list);
  assert.deepEqual([a, b].map(job => list.find(item => item.id === job.op.id).queuePosition), [15, 16]);
  hidden(a.view());
  hidden(b.view());
  assert.equal(times.length, 2);
  assert.throws(() => start(), { code: 'OPERATION_QUEUE_FULL' });
  gate.resolve();
  await Promise.all(blockers.map(job => job.op.done));
  assert.deepEqual(order, Array.from({ length: 16 }, (_, i) => i));
  const results = await Promise.all([a.op.done, b.op.done]);
  assert.ok(results.every(item => item.hashes.sha256 === f.sha256 && item.attempts === 2));
  assert.equal(times.length, 4);
  assert.ok(times[2] - times[1] >= 1000);
  t.diagnostic(JSON.stringify({ retryMs: Math.round(times[2] - times[1]), peak: f.peak(), queued: 16 }));
  assert.ok(f.peak() <= 2);
  assert.deepEqual(await f.leftovers(), []);
});

for (const size of [80 * 1024, 9 * MiB]) {
  test('no early GET or extra retry credit through rapid and sustained pauses, size ' + size, async t => {
    const times = [];
    const f = await fixture(t, { size, policy() {
      times.push(performance.now());
      return { status: 429, after: '1' };
    } });
    const job = operations(t, f)();
    await waitFor(() => job.view().retryInMs > 0);
    for (let i = 0; i < 3; i++) {
      job.control('pause');
      job.control('resume');
    }
    await waitFor(() => job.view().retryInMs > 0 && job.view().attempt === 3);
    assert.equal(f.center.controlQueue(f.center.list(), 'pause', 'owner'), 1);
    await sleep(1050);
    assert.equal(times.length, 2);
    assert.equal(job.view().state, 'paused');
    hidden(job.view());
    assert.equal(capacity().active, 0);
    assert.equal(f.center.controlQueue(f.center.list('owner'), 'resume', 'owner'), 1);
    await assert.rejects(job.op.done, { code: 'HTTP_ERROR' });
    assert.equal(times.length, 3);
    assert.ok(times[1] - times[0] >= 1000 && times[2] - times[1] >= 1000);
    hidden(job.view());
    await bothPermits(f.center);
  });
}

test('a drained range preserves its cursor and validator across throttling, cancellation and shutdown', async t => {
  for (const end of ['resume', 'cancel', 'shutdown']) {
    const f = await fixture(t, { policy: i => i === 0 ? { cut: MiB } : i === 1
      ? { status: 503, after: end === 'resume' ? '1' : '60' } : {} });
    await f.center.configure({ parallelism: 1 });
    const job = operations(t, f)();
    await waitFor(() => job.view().retryReason === 'unavailable');
    // A reset can discard the last TCP chunk before it reaches disk.
    const cursor = f.requests[1].start;
    assert.ok(cursor > 0 && cursor <= MiB);
    assert.equal(job.view().resumedBytes, cursor);
    assert.equal(capacity().active, 0);
    await bothPermits(f.center);
    if (end === 'resume') {
      job.control('pause');
      assert.deepEqual(job.view().pauseCheckpoint, { state: 'saved', bytes: cursor });
      job.control('resume');
      assert.equal(Object.hasOwn(job.view(), 'pauseCheckpoint'), false);
      const result = await job.op.done;
      assert.equal(result.attempts, 3);
      assert.equal(result.hashes.sha256, f.sha256);
      assert.equal(f.sent(), MiB + f.size - cursor);
      assert.deepEqual(f.requests.slice(1).map(r => [r.start, r.guard]), [[cursor, '"release1"'], [cursor, '"release1"']]);
    } else {
      f.center.closing = end === 'shutdown';
      const at = performance.now();
      job.op.controller.abort();
      await assert.rejects(job.op.done, { code: 'CANCELED' });
      assert.ok(performance.now() - at < 1000);
      assert.equal(f.requests.length, 2);
    }
    hidden(job.view());
    assert.equal((await f.leftovers()).length, end === 'shutdown' ? 2 : 0);
  }
});

test('untrusted cooldowns fail closed and a cancelled network retry has no leftover body', async t => {
  const future = new Date(Date.now() + 30_000).toUTCString();
  assert.ok(retryAfter({ 'retry-after': future }) > 28_000);
  for (const value of ['999999999999999999999999', '1, 60', 'x', '61', '0.5', '-1', '123secret']) {
    const f = await fixture(t, { size: 1024, policy: () => ({ status: 503, after: value }) });
    const file = f.task();
    await assert.rejects(file.start(), { code: 'HTTP_ERROR' });
    assert.equal(f.requests.length, 1);
    hidden(file.view());
  }
  const f = await fixture(t, { size: MiB, policy: () => ({ cut: MiB / 2 }) });
  const file = operations(t, f)({ retryDelayMs: 10_000 });
  await waitFor(() => file.view().retryReason === 'network');
  assert.ok(file.view().retryInMs > 0 && file.view().retryInMs <= 10000);
  file.op.controller.abort();
  await assert.rejects(file.op.done, { code: 'CANCELED' });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await readdir(f.root), ['transfer-parts']);
  hidden(file.view());
});

test('conflicting Retry-After lines must not turn the shorter delay into permission to retry', async t => {
  const f = await fixture(t, { size: 1024, policy: () => ({ status: 429, after: ['0', '45'] }) });
  const file = f.task();
  await assert.rejects(file.start(), { code: 'HTTP_ERROR' });
  assert.equal(f.requests.length, 1);
  hidden(file.view());
});

test('pausing while the error is being processed cannot reset a server refusal or an explicit retry budget', async t => {
  const f = await fixture(t, { size: 1024 });
  for (const wait of [1000, 90_000]) {
    const file = f.task();
    const times = [];
    const downloadImpl = async () => {
      times.push(performance.now());
      assert.ok(times.length <= 2);
      file.control('pause');
      file.control('resume');
      throw Object.assign(new Error('private'), { code: 'HTTP_ERROR', detail: { status: 429, wait } });
    };
    await assert.rejects(file.start({ downloadImpl, retries: 1 }), { code: 'HTTP_ERROR' });
    if (wait === 1000) {
      assert.equal(times.length, 2);
      assert.ok(times[1] - times[0] >= 1000);
    } else assert.equal(times.length, 1);
    hidden(file.view());
  }
});

test('cancelling after the cooldown but before file admission cannot release a peer permit', async t => {
  const f = await fixture(t, { size: 1024, policy: () => ({ status: 503, after: '1' }) });
  const start = operations(t, f);
  const job = start();
  await waitFor(() => job.view().retryReason === 'unavailable');
  const active = AbortSignal.timeout(800);
  await f.center.acquire(active);
  await f.center.acquire(active);
  try {
    await waitFor(() => job.view().state === 'queued');
    hidden(job.view());
    job.op.controller.abort();
    await assert.rejects(job.op.done, { code: 'CANCELED' });
    assert.equal(capacity().active, 0);
    const waiting = new AbortController();
    const turn = f.center.acquire(waiting.signal);
    waiting.abort();
    await assert.rejects(turn, { name: 'AbortError' });
    assert.equal(f.requests.length, 1);
  } finally {
    f.center.release();
    f.center.release();
  }
  await bothPermits(f.center);
});

for (const queue of ['worker', 'file']) {
  test('shutdown keeps the range when the retry is waiting for a ' + queue + ' slot', async t => {
    const f = await fixture(t, { policy: i => i === 0 ? { cut: MiB } : { status: 503, after: '1' } });
    await f.center.configure({ parallelism: 1 });
    const start = operations(t, f);
    const job = start();
    await waitFor(() => job.view().retryReason === 'unavailable');
    const gate = Promise.withResolvers();
    const peers = [];
    if (queue === 'worker') {
      for (let i = 0; i < 2; i++) peers.push(start({}, () => gate.promise));
    } else {
      const deadline = AbortSignal.timeout(800);
      await f.center.acquire(deadline);
      await f.center.acquire(deadline);
    }
    try {
      await waitFor(() => job.view().state === (queue === 'worker' ? 'waiting' : 'queued'));
      hidden(job.view());
      f.center.closing = true;
      job.op.controller.abort();
      await assert.rejects(job.op.done, { code: 'CANCELED' });
      assert.equal(f.requests.length, 2);
      assert.equal((await f.leftovers()).length, 2);
    } finally {
      if (peers.length) {
        gate.resolve();
        await Promise.all(peers.map(peer => peer.op.done));
      } else {
        f.center.release();
        f.center.release();
      }
    }
    await bothPermits(f.center);
  });
}

test('simultaneous range refusals respect the longest confirmed server deadline', async t => {
  const f = await fixture(t, { size: 16 * MiB, policy: () => ({ stall: true }) });
  await f.center.configure({ parallelism: 4 });
  const ready = Promise.withResolvers();
  let calls = 0;
  const job = operations(t, f)({ requestImpl: async (url, options) => {
    const i = calls++;
    if (!i) return f.requestImpl(url, options);
    if (calls === 4) ready.resolve();
    await ready.promise;
    return { status: i === 2 ? 503 : 429, headers: { 'retry-after': i === 2 ? '45' : '1' }, stream: [] };
  } });
  try {
    await waitFor(() => job.view().retryInMs > 0);
    assert.equal(calls, 4);
    assert.ok(job.view().retryInMs > 40_000);
    assert.equal(job.view().retryReason, 'unavailable');
    assert.equal(capacity().active, 0);
  } finally {
    ready.resolve();
    job.op.controller.abort();
    await assert.rejects(job.op.done, { code: 'CANCELED' });
  }
});
