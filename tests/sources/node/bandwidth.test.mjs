import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { TransferCenter, transferFor } from '../../../backend/sources/transfer-center.mjs';
import { runOperation, capacity } from '../../../backend/sources/operations.mjs';
import { observeRates, withActivePair, fixture, savedAfterPause, waitFor, data, digest, MiB } from '../transfer-fixture.mjs';

test('real HTTP: a four-lane file shares one live cap fairly with a single stream, without restarting either', async t => {
  const f = await fixture(t, { size: data.length });
  await f.center.configure({ parallelism: 4, limitKiBps: 1024 });
  const four = f.task(f.center, 'runtime.library.install', null);
  const single = f.task(f.center, 'components.install', 'other');
  const files = [four, single];
  const { sample, counts } = observeRates(t, f.center, files);
  const results = await withActivePair(files, async () => {
    await sample(1024);
    await f.center.configure({ limitKiBps: 4096 });
    await sample(4096);
    await f.center.configure({ limitKiBps: 512 });
    await sample(512);
    await f.center.configure({ limitKiBps: 0 });
  });
  assert.deepEqual(counts(), [data.length, data.length]);
  assert.ok(results.every(r => r.attempts === 1 && r.hashes.sha256 === f.sha256));
  assert.equal(f.requests.length, 5);
  assert.equal(f.sent(), 2 * data.length);
  for (const file of [four, single]) assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('live lanes: both active files resize under one game cap without granting a third file slot', async t => {
  const f = await fixture(t, { size: 36 * MiB });
  await f.center.configure({ gameLimitKiBps: 1024, limitKiBps: 4096 });
  f.center.setGameActive(true);
  const files = ['A', 'B'].map(id => f.task(f.center, 'core.install', id));
  const queued = f.task(f.center, 'core.install', 'C');
  const { sample } = observeRates(t, f.center, files);
  const stopped = files.map(file => assert.rejects(file.start(), { code: 'CANCELED' }));
  try {
    await waitFor(() => files.every(file => file.view().bytes > 0 && file.view().liveParallelism?.pending === 2));
    stopped.push(assert.rejects(queued.start(), { code: 'CANCELED' }));
    await waitFor(() => queued.view().state === 'queued');
    await f.center.configure({ parallelism: 4 });
    await waitFor(() => f.requests.length === 8);
    assert.deepEqual(files.map(file => file.view().connections), [4, 4]);
    assert.equal(f.center.limitReason, 'game');
    await sample(1024);
    await f.center.configure({ parallelism: 1 });
    assert.equal(queued.view().state, 'queued');
    assert.equal(queued.view().liveParallelism, undefined);
    assert.deepEqual(files.map(file => file.view().liveParallelism?.target), [1, 1]);
    assert.deepEqual(files.map(file => file.view().connections), [4, 4]);
    assert.equal(f.requests.length, 8);
  } finally {
    queued.op.controller.abort();
    for (const file of files) file.op.controller.abort();
    await Promise.all(stopped);
  }
  assert.deepEqual(await f.leftovers(), []);
});

test('low-speed waits do not count as network idle; cancel, pause, shutdown and explicit restart keep their boundaries', async t => {
  const f = await fixture(t);
  await f.center.configure({ limitKiBps: 1 });
  const a = f.task();
  const b = f.task(f.center, 'import.commit', null);
  const first = assert.rejects(a.start({ idleTimeoutMs: 35 }), { code: 'CANCELED' });
  const second = assert.rejects(b.start({ adaptive: false, idleTimeoutMs: 35 }), { code: 'CANCELED' });
  await waitFor(() => a.view().bytes > 75 && b.view().bytes > 75);
  assert.equal(f.requests.length, 3);
  const started = performance.now();
  b.op.controller.abort();
  await second;
  assert.ok(performance.now() - started < 500);
  a.control('pause');
  const { frozen, saved } = await savedAfterPause(f, a);
  await sleep(120);
  assert.equal(a.view().bytes, frozen);
  assert.equal(a.view().pauseCheckpoint.bytes, saved);
  assert.equal(a.view().state, 'paused');
  f.center.closing = true;
  a.op.controller.abort();
  await first;
  const next = new TransferCenter(f.root);
  await next.initialize();
  assert.equal(next.limitKiBps, 1);
  assert.equal(next.parallelism, 2);
  assert.deepEqual(next.list(), []);
  assert.equal(f.requests.length, 3);
  const again = f.task(next);
  const complete = again.start();
  await waitFor(() => again.view().bytes > saved);
  assert.equal(again.view().resumedBytes, saved);
  assert.ok(f.requests.slice(3).every(request => request.start > 0 && request.guard === '"release1"'));
  await next.configure({ limitKiBps: 0 });
  assert.equal((await complete).hashes.sha256, f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('real upstream stalls still time out and a corrupt paced file cannot replace its destination', async t => {
  for (const [policy, code] of [[{ stall: true }, 'TIMEOUT'], [{ corrupt: true }, 'HASH_MISMATCH']]) {
    const f = await fixture(t, { size: 48 * 1024, policy: () => policy });
    await f.center.configure({ limitKiBps: 256 });
    const file = f.task();
    await writeFile(file.dest, 'original');
    await assert.rejects(file.start({ idleTimeoutMs: 35, retries: 0 }), { code });
    assert.equal(f.requests.length, 1);
    assert.equal(await readFile(file.dest, 'utf8'), 'original');
    assert.deepEqual(await f.leftovers(), []);
  }
});

test('batch parking includes the bounded source queue and wakes no individually paused or local task', async t => {
  const f = await fixture(t, { size: MiB });
  await f.center.configure({ limitKiBps: 8 });
  const files = [];
  const services = { operations: {
    create({ kind, instanceId }) {
      const file = f.task(f.center, kind, instanceId);
      files.push(file);
      return file.op;
    },
    start(op, run) { op.done = run({ signal: op.controller.signal }); },
  } };
  let starts = 0;
  const runs = ['first', 'second', 'third', 'fourth'].map((instanceId, index) => runOperation({
    services, instanceId, kind: 'components.install', remoteFile: true, run: () => { starts++; return files[index].start(); },
  }));
  const local = runOperation({ services, instanceId: 'local', kind: 'components.install', run: () => 'local' });
  await waitFor(() => files[0].view().bytes > 0 && files[1].view().bytes > 0);
  const items = () => f.center.list('session');
  const batch = action => f.center.controlQueue(items(), action, 'session');
  assert.equal(items().length, 4);
  assert.equal(capacity().queued, 3);
  files[0].control('pause');
  assert.equal(batch('pause'), 3);
  assert.equal(batch('pause'), 0);
  assert.equal(await local.done, 'local');
  await waitFor(() => capacity().active === 0 && capacity().queued === 0);
  assert.equal(starts, 2);
  assert.ok(items().every(item => item.state === 'paused'));
  assert.equal(items().filter(item => item.batchPaused).length, 3);
  assert.equal(f.center.controlQueue(items(), 'resume', 'different'), 0);
  assert.equal(batch('resume'), 3);
  assert.equal(batch('resume'), 0);
  await f.center.configure({ limitKiBps: 0 });
  await Promise.all(runs.slice(1).map(op => op.done));
  assert.equal(files[0].view().state, 'paused');
  files[0].control('resume');
  await runs[0].done;
  assert.equal(starts, 4);
  assert.equal(capacity().active, 0);
  assert.equal(capacity().queued, 0);
});

test('preferences are partial, durable, strictly numeric and safe to load from 0.3', async t => {
  const f = await fixture(t);
  await f.center.store.write('preferences.json', { parallelism: 4 });
  const next = new TransferCenter(f.root);
  await next.initialize();
  assert.equal(next.limitKiBps, 0);
  assert.equal(next.parallelism, 4);
  await next.configure({ limitKiBps: MiB });
  await next.configure({ parallelism: 1 });
  for (const limitKiBps of [-1, 1.5, MiB + 1, Infinity, NaN, null, undefined, '100', true, [512], { value: 1 }]) {
    await assert.rejects(next.configure({ limitKiBps }), { code: 'BAD_REQUEST' });
  }
  for (const input of [{}, [], { limitKiBps: 4, parallelism: 8 }, { limitKiBps: 4, url: 'extra' }]) {
    await assert.rejects(next.configure(input), { code: 'BAD_REQUEST' });
  }
  const restart = new TransferCenter(f.root);
  await restart.initialize();
  assert.equal(restart.limitKiBps, MiB);
  assert.equal(restart.parallelism, 1);
  await restart.store.write('preferences.json', { parallelism: 2, limitKiBps: -3 });
  const corrupted = new TransferCenter(f.root);
  await corrupted.initialize();
  assert.equal(corrupted.limitKiBps, 0);
});

// A sender can be ahead or behind the receiver because of TCP buffering.
// Measure actual grants and how often at least one lane is waiting for the
// limiter, independently of the source/write path. No per-chunk history.
function observeBudget(limiter, a, b) {
  const take = limiter.take.bind(limiter);
  let bytes = 0, grants = 0, pending = 0, waitingSince = 0, waited = 0;
  // Replay grants at the fixed test rate to estimate how much refill hit
  // the 75 ms ceiling. Attribute it to the state at the gap, not a guessed
  // cause: pending takes, outstanding writes, or neither (e.g. socket wait).
  const bytesPerMs = limiter.limitKiBps * 1024 / 1000;
  const spill = { queued: 0, writing: 0, idle: 0 };
  let creditMs = 0, last = performance.now();
  function account() {
    const now = performance.now();
    creditMs += now - last;
    last = now;
    if (creditMs > 75) {
      const state = pending ? 'queued' : bytes > a.bytes + b.bytes ? 'writing' : 'idle';
      spill[state] += creditMs - 75;
      creditMs = 75;
    }
  }
  for (const task of [a, b]) {
    const measure = task.measure.bind(task);
    task.measure = (...args) => {
      account();
      return measure(...args);
    };
  }
  const record = n => {
    creditMs -= n / bytesPerMs;
    bytes += n;
    grants++;
    return n;
  };
  limiter.take = (...args) => {
    account();
    const n = take(...args);
    if (typeof n === 'number') return record(n);
    if (!pending++) waitingSince = performance.now();
    const done = () => {
      account();
      if (!--pending) waited += performance.now() - waitingSince;
    };
    return n.then(count => { done(); return record(count); }, error => { done(); throw error; });
  };
  return () => {
    account();
    return { bytes, grants, waited: waited + (pending ? performance.now() - waitingSince : 0), spill: { ...spill } };
  };
}

test('real HTTP: both four-connection transfers consume one 8 MiB/s budget', async t => {
  const f = await fixture(t, { size: 32 * MiB });
  await f.center.configure({ limitKiBps: 8192, parallelism: 4 });
  const a = f.task();
  const b = f.task(f.center, 'runtime.provision', 'B');
  const budget = observeBudget(f.center.bandwidth, transferFor(a.op.controller.signal), transferFor(b.op.controller.signal));
  const both = Promise.all([a.start(), b.start()]);
  const stats = () => [performance.now(), a.view().bytes, b.view().bytes, f.sent()];
  await waitFor(() => a.view().bytes > 4 * MiB && b.view().bytes > 4 * MiB);
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const cpu = process.cpuUsage();
  const loop = performance.eventLoopUtilization();
  const before = budget();
  delay.enable();
  const [start, xx, yy, zz] = stats();
  await sleep(4900);
  const [stop, x, y, z] = stats();
  delay.disable();
  const after = budget();
  const usage = process.cpuUsage(cpu);
  const rate = diff => Number((diff * 1000 / (stop - start) / MiB).toFixed(3));
  const total = rate(x + y - xx - yy);
  // TCP buffers can move the sender's window in either direction. Inspect
  // that count separately from bytes consumed by the actual downloader.
  t.diagnostic(JSON.stringify({ elapsedMs: Math.round(stop - start), capMiBps: 8, peak: f.peak(),
    serverMiBps: rate(z - zz), rates: [rate(x - xx), rate(y - yy)], totalMiBps: total,
    grantedMiBps: rate(after.bytes - before.bytes), grants: after.grants - before.grants,
    waitingForBudgetMs: Math.round(after.waited - before.waited),
    estimatedSpillMs: Object.fromEntries(Object.keys(after.spill).map(k => [k, Math.round(after.spill[k] - before.spill[k])])),
    cpuPct: Math.round((usage.user + usage.system) / (stop - start) / 10),
    busyPct: Math.round(performance.eventLoopUtilization(loop).utilization * 100),
    loopP99Ms: Math.round(delay.percentile(99) / 1e6), loopMaxMs: Math.round(delay.max / 1e6) }));
  await f.center.configure({ limitKiBps: 0 });
  for (const result of await both) assert.equal(result.hashes.sha256, f.sha256);
  assert.ok(total > 6.4 && total < 8.5);
  assert.ok([x - xx, y - yy].every(bytes => rate(bytes) > total * 0.4 && rate(bytes) < total * 0.6));
  assert.equal(f.requests.length, 8);
  assert.equal(f.sent(), 2 * f.size);
  assert.deepEqual(await f.leftovers(), []);
});

test('the single-stream network deadline excludes pacing but still bounds an upstream trickle', async t => {
  const slow = await fixture(t, { size: 8192 });
  await slow.center.configure({ limitKiBps: 32 });
  const start = performance.now();
  const result = await slow.task().start({ adaptive: false, retries: 0, timeoutMs: 125 });
  assert.ok(performance.now() - start > 150);
  assert.equal(result.hashes.sha256, slow.sha256);

  const stalled = await fixture(t, { size: MiB, delay: 40 });
  await assert.rejects(stalled.task().start({ adaptive: false, retries: 0, timeoutMs: 125 }), { code: 'TIMEOUT' });
  assert.equal(stalled.requests.length, 1);
  assert.deepEqual(await stalled.leftovers(), []);
});

test('parked and rejoining source workers count once against admission, including cancellation in both states', async t => {
  const f = await fixture(t, { size: 96 * 1024 });
  await f.center.configure({ limitKiBps: 16 });
  const files = new Map();
  const services = { operations: {
    create({ kind, instanceId }) {
      const file = f.task(f.center, kind, instanceId);
      files.set(instanceId, file);
      return file.op;
    },
    start(op, run) { op.done = run({ signal: op.controller.signal }); },
  } };
  const submit = instanceId => runOperation({
    services, instanceId, kind: 'core.install', run: () => files.get(instanceId).start(),
  });
  const batch = action => f.center.controlQueue(f.center.list('user'), action, 'user');
  const jobs = Array.from({ length: 12 }, (_, i) => submit('instance-' + i));
  await waitFor(() => f.center.list().filter(row => row.bytes).length === 2);
  assert.equal(batch('pause'), 12);
  await waitFor(() => capacity().active === 0 && capacity().queued === 0);
  const cancelled = assert.rejects(jobs.pop().done, { code: 'CANCELLED' });
  files.get('instance-11').op.controller.abort();
  await cancelled;
  assert.equal(batch('resume'), 11);
  await waitFor(() => capacity().queued === 9 && files.get('instance-0').view().state === 'downloading');
  const left = assert.rejects(jobs.pop().done, { code: 'CANCELLED' });
  files.get('instance-10').op.controller.abort();
  await left;
  for (let i = 0; i < 8; i++) jobs.push(submit('extra-' + i));
  assert.throws(() => submit('over-limit'), { code: 'OPERATION_QUEUE_FULL' });
  assert.equal(capacity().queued, 16);
  await f.center.configure({ limitKiBps: 0 });
  await Promise.all(jobs.map(job => job.done));
  assert.equal(capacity().active, 0);
  assert.equal(capacity().queued, 0);
});

test('an initially unlimited GET adopts the saved limit in place; competing preferences cannot overwrite it', async t => {
  const f = await fixture(t, { size: 4 * MiB, delay: 6 });
  const item = f.task();
  const running = item.start({ adaptive: false, retries: 0, timeoutMs: 650 });
  await waitFor(() => item.view().bytes >= 65536);
  const save = f.center.configure({ limitKiBps: 128 });
  await assert.rejects(f.center.configure({ parallelism: 4 }), { code: 'CONFLICT' });
  await save;
  assert.deepEqual(await f.center.store.read('preferences.json'), { limitKiBps: 128, parallelism: 2 });
  await sleep(100);
  const base = item.view().bytes;
  await sleep(700);
  const change = item.view().bytes - base;
  assert.ok(change > 64 * 1024 && change < 112 * 1024, String(change));
  await f.center.configure({ limitKiBps: 0 });
  assert.equal((await running).hashes.sha256, f.sha256);
  assert.equal(f.requests.length, 1);
});

const offer = (center, file) => center.bandwidthOffer(file.op.id);
const change = (center, file, preferred) => {
  const before = offer(center, file);
  const result = center.setBandwidthPriority(file.op.id, before.revision, preferred);
  assert.deepEqual(result, offer(center, file));
  assert.ok(Number.isSafeInteger(result.revision) && result.revision > 0);
  assert.notEqual(before.revision, result.revision);
  assert.deepEqual(result, { revision: result.revision, preferred });
  return result.revision;
};
const conflict = (center, file, revision, preferred) => assert.throws(
  () => center.setBandwidthPriority(file.op.id, revision, preferred), { code: 'CONFLICT', status: 409 });
const at = (hour, day = 1) => new Date(2026, 2, day, hour).getTime();

test('loopback HTTP: switch 4+1 file weights in flight, retain one cap and restore equal shares', async t => {
  const f = await fixture(t, { size: data.length });
  const { center } = f;
  await center.configure({ parallelism: 4, limitKiBps: 4096 });
  const a = f.task(center, 'runtime.library.install', null);
  const b = f.task(center, 'core.install', 'B');
  const { counts } = observeRates(t, center, [a, b]);
  const sample = async target => {
    const before = counts();
    const start = performance.now();
    await sleep(1300);
    const elapsed = performance.now() - start;
    const [left, right] = counts().map((n, i) => n - before[i]);
    const total = left + right;
    const perMs = 4096 * 1024 / 1000;
    t.diagnostic(JSON.stringify({ target, share: +(left / total).toFixed(3),
      totalKiBps: Math.round(total * 1000 / elapsed / 1024) }));
    assert.ok(total > perMs * elapsed * 0.8 && total <= perMs * (elapsed + 75) + 1);
    assert.ok(Math.abs(left / total - target) < 0.08);
  };
  const results = await withActivePair([a, b], async () => {
    // Wait for all four checked bodies, not just their worker reservations.
    await waitFor(() => a.view().segments?.every(s => s.bytes > 0));
    const first = offer(center, a);
    const other = offer(center, b);
    assert.equal(first.preferred, false);
    assert.deepEqual(offer(center, a), first);
    assert.equal(center.bandwidthOffer('absent'), null);
    for (const revision of [null, '1', String(first.revision), 0, other.revision]) conflict(center, a, revision, true);
    for (const preferred of [false, null, undefined, 1, 'true']) conflict(center, a, first.revision, preferred);
    const chosen = change(center, a, true);
    conflict(center, a, first.revision, true);
    conflict(center, a, chosen, true);
    conflict(center, b, other.revision, true);
    await sample(0.75);
    const replace = change(center, b, true);
    assert.equal(offer(center, a).preferred, false);
    conflict(center, a, chosen, false);
    conflict(center, a, offer(center, a).revision, false);
    await sample(0.25);
    change(center, b, false);
    conflict(center, b, replace, false);
    await sample(0.5);
    assert.equal(f.requests.length, 5);
    await center.configure({ limitKiBps: 0 });
  });
  assert.deepEqual(counts(), [f.size, f.size]);
  assert.equal(f.sent(), 2 * f.size);
  assert.equal(f.requests.length, 5);
  assert.ok(results.every(r => r.attempts === 1 && r.hashes.sha256 === f.sha256));
  assert.deepEqual(await f.leftovers(), []);
});

test('game and overnight caps refresh offers, including masked settings, without persisting a choice', async t => {
  const f = await fixture(t);
  const { center } = f;
  const file = f.task();
  const dailyLimit = { start: '23:00', end: '05:00', limitKiBps: 4 };
  t.mock.timers.enable({ apis: ['Date'], now: at(23) });
  await center.configure({ dailyLimit, gameLimitKiBps: 2 });
  const done = file.start();
  try {
    await waitFor(() => file.view().segments?.every(s => s.bytes > 0));
    const first = change(center, file, true);
    center.setGameActive(true);
    assert.equal(center.bandwidth.limitKiBps, 2);
    conflict(center, file, first, false);
    const game = offer(center, file);
    assert.equal(game.preferred, true);
    await assert.rejects(center.configure({ limitKiBps: 16 }, () => { throw new Error('revoked'); }), /revoked/);
    assert.deepEqual(offer(center, file), game);
    await center.configure({ limitKiBps: 16 });
    conflict(center, file, game.revision, false);
    center.setGameActive(false);
    const evening = offer(center, file);
    t.mock.timers.setTime(at(5, 2));
    conflict(center, file, evening.revision, false);
    assert.equal(center.bandwidth.limitKiBps, 16);
    const morning = offer(center, file);
    assert.equal(morning.preferred, true);
    t.mock.timers.setTime(at(23, 2));
    await center.configure({ limitKiBps: 0 });
    assert.equal(offer(center, file).preferred, true);
    t.mock.timers.setTime(at(5, 3));
    assert.equal(offer(center, file), null);
    t.mock.timers.setTime(at(23, 3));
    assert.equal(offer(center, file).preferred, false);
    conflict(center, file, morning.revision, false);
    assert.deepEqual(await center.store.read('preferences.json'), { parallelism: 2, limitKiBps: 0, dailyLimit, gameLimitKiBps: 2 });
    assert.equal(f.requests.length, 2);
    await center.configure({ dailyLimit: null });
    assert.equal((await done).hashes.sha256, f.sha256);
  } finally {
    file.op.controller.abort();
    await done.catch(() => {});
  }
});

test('pause, re-entry, cancel and file release revoke the choice immediately and invalidate peers', async t => {
  const f = await fixture(t);
  const { center } = f;
  await center.configure({ limitKiBps: 256, parallelism: 1 });
  const a = f.task(), b = f.task(center, 'runtime.provision', 'B'), c = f.task(center, 'core.fabric.prepare', 'C');
  assert.equal(offer(center, a), null);
  // Each file checks its own resume directory before asking for a slot.
  // Filesystem callbacks need not run in start() order. Occupy both slots
  // before starting C so this test always pauses an active transfer.
  const canceled = file => assert.rejects(file.start(), { code: 'CANCELED' });
  const runs = [a, b].map(canceled);
  try {
    await waitFor(() => a.view().bytes > 0 && b.view().bytes > 0);
    runs.push(canceled(c));
    await waitFor(() => c.view().state === 'queued');
    assert.equal(c.view().state, 'queued');
    assert.equal(offer(center, c), null);
    const first = change(center, a, true);
    const old = offer(center, b);
    a.control('pause');
    assert.equal(offer(center, a), null);
    conflict(center, b, old.revision, true);
    await waitFor(() => offer(center, c));
    const next = change(center, c, true);
    a.control('resume');
    assert.equal(offer(center, a), null);
    const peer = offer(center, b);
    c.op.controller.abort();
    assert.equal(offer(center, c), null);
    conflict(center, b, peer.revision, true);
    conflict(center, c, next, false);
    await waitFor(() => offer(center, a) && a.view().resumedBytes > 0);
    assert.equal(offer(center, a).preferred, false);
    conflict(center, a, first, false);
    change(center, a, true);
    for (const item of [...center.liveDownloads(), ...center.list(), a.op.progress]) {
      for (const key of ['preferred', 'bandwidthOffer', 'revision']) assert.ok(!Object.hasOwn(item, key));
    }
    center.closing = true;
    assert.equal(offer(center, a), null);
  } finally {
    center.closing = false;
    for (const file of [a, b, c]) file.op.controller.abort();
    await Promise.all(runs);
  }
  assert.deepEqual(await f.leftovers(), []);
});

test('a short retry without releasing the file permit still loses priority and checks a new body', async t => {
  const f = await fixture(t, { size: 512 * 1024 });
  const { center } = f;
  await center.configure({ limitKiBps: 1024 });
  const a = f.task();
  const first = new PassThrough();
  const headers = Promise.withResolvers();
  const prefix = 64 * 1024;
  let calls = 0;
  const done = a.start({ adaptive: false, retryDelayMs: 200, requestImpl: async (...args) => {
    if (++calls === 1) return { status: 200, headers: {}, stream: first };
    await headers.promise;
    return f.requestImpl(...args);
  } });
  try {
    first.write(data.subarray(0, prefix));
    await waitFor(() => a.view().bytes === prefix);
    const old = change(center, a, true);
    first.destroy(Object.assign(new Error('lost'), { code: 'ECONNRESET' }));
    await waitFor(() => a.view().state === 'retrying');
    assert.equal(offer(center, a), null);
    await waitFor(() => calls === 2);
    assert.equal(offer(center, a), null);
    headers.resolve();
    await waitFor(() => offer(center, a));
    conflict(center, a, old, false);
    assert.equal(offer(center, a).preferred, false);
    change(center, a, true);
    assert.equal((await done).hashes.sha256, f.sha256);
    assert.equal(f.requests[0].start, prefix);
    assert.equal(offer(center, a), null);
    assert.equal(calls, 2);
  } finally {
    headers.resolve();
    a.op.controller.abort();
    await done.catch(() => {});
  }
});

test('normal segment turnover expires revisions, a manual reconnect also releases the preference', async t => {
  const prefix = 64 * 1024;
  const f = await fixture(t, { size: 8 * MiB, policy: i => i === 1 ? {} : { stopAfter: prefix } });
  const { center } = f;
  await center.configure({ limitKiBps: 16 * 1024 });
  const file = f.task();
  const second = Promise.withResolvers();
  const done = file.start({ requestImpl: async (...args) => {
    if (f.requests.length === 1) await second.promise;
    return f.requestImpl(...args);
  } });
  try {
    await waitFor(() => file.view().bytes === prefix);
    const initial = change(center, file, true);
    second.resolve();
    await waitFor(() => file.view().bytes === prefix + f.size / 2 && file.view().connections === 1);
    conflict(center, file, initial, false);
    const one = offer(center, file);
    assert.equal(one.preferred, true);
    const now = performance.now.bind(performance);
    t.mock.method(performance, 'now', () => now() + 10_000);
    center.reconnect(file.op.id, file.view().reconnectRevision);
    assert.equal(offer(center, file), null);
    await waitFor(() => file.view().bytes === 2 * prefix + f.size / 2);
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[2].start, prefix);
    assert.equal(offer(center, file).preferred, false);
    conflict(center, file, one.revision, true);
  } finally {
    second.resolve();
    file.op.controller.abort();
    await assert.rejects(done, { code: 'CANCELED' });
  }
});

test('only a live cancellable single Java or core file can be selected', async t => {
  const f = await fixture(t, { size: 64 * 1024 });
  const { center } = f;
  await center.configure({ limitKiBps: 1 });
  for (const kind of ['core.installer.download', 'core.library.download', 'core.installer.install',
    'components.install', 'components.upgrade', 'import.commit']) {
    const file = f.task(center, kind);
    const stopped = assert.rejects(file.start(), { code: 'CANCELED' });
    try {
      await waitFor(() => file.view().bytes > 0);
      if (kind === 'core.installer.download' || kind === 'core.library.download') {
        assert.equal(offer(center, file).preferred, false);
        for (const [target, property, value] of [[file.op, 'committing', true], [file.op, 'cancellable', false],
          [file.op, 'state', 'failed'], [transferFor(file.op.controller.signal), 'status', 'verifying']]) {
          const saved = target[property];
          target[property] = value;
          assert.equal(offer(center, file), null);
          target[property] = saved;
        }
      } else assert.equal(offer(center, file), null);
    } finally {
      file.op.controller.abort();
      await stopped;
    }
  }
});
