import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { managedLoaderSpec } from '../../../backend/runtime/managed-loader-spec.js';
import { loaderLibraries } from '../../../backend/sources/loader-library-pins.mjs';
import { prepareLoaderLibraries } from '../../../backend/sources/loader-libraries.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { fixture } from '../pinned-tls-fixture.mjs';
import { resolver, waitFor } from '../transfer-fixture.mjs';

const spec = managedLoaderSpec('neoforge', '26.3');
const digest = (body, algorithm) => createHash(algorithm).update(body).digest('hex');
const cachePath = (root, entry) => join(root, 'cache', 'loader-libraries', entry.sha256, 'blob');

async function setup(t, sizes) {
  const jobs = [];
  t.after(async () => {
    for (const job of jobs) job.op.controller.abort();
    await Promise.allSettled(jobs.map(job => job.done));
  });
  const bodies = sizes.map((size, i) => Buffer.alloc(size, i + 1));
  const rows = bodies.map((body, i) => ['maven', 'dev.fixture:lib' + i + ':1', body.length,
    digest(body, 'sha1'), digest(body, 'sha256')]);
  const entries = loaderLibraries(spec, rows);
  const stats = { active: 0, peak: 0, send: ({ body, res }) => res.end(body) };
  const events = [];
  const { root, sockets } = await fixture(t, (req, res) => {
    const index = entries.findIndex(e => new URL(e.url).pathname === req.url);
    assert.notEqual(index, -1);
    stats.peak = Math.max(stats.peak, ++stats.active);
    events.push({ index, socket: req.socket, start: performance.now() });
    res.on('close', () => { stats.active--; });
    stats.send({ index, body: bodies[index], req, res });
  });
  const center = new TransferCenter(root);
  await center.initialize();
  let serial = 0;
  async function start(managerRoot = root, from = 0, to = rows.length) {
    const job = await mkdtemp(join(managerRoot, 'job-'));
    const work = join(job, 'work');
    await mkdir(work);
    const op = { kind: 'core.installer.install', id: 'op-' + ++serial, instanceId: 'fixture',
      controller: new AbortController(), state: 'running', cancellable: true, progress: {} };
    center.register(op);
    const history = [];
    const view = () => center.list().find(item => item.id === op.id);
    const done = prepareLoaderLibraries({
      managerRoot, job, work, spec, resolver, signal: op.controller.signal,
      progress(p) { op.progress = p; history.push(p); },
    }, rows.slice(from, to)).finally(() => center.finish(op));
    jobs.push({ op, done });
    return { done, history, work, op, view, control: action => center.control(op.id, action) };
  }
  return { root, center, bodies, entries, start, stats, events, sockets };
}

// Replay each distribution in order, omitting local extraction. The one
// fixture TLS origin, coordinates, bytes and digests are all synthetic.
async function replay(t, profile) {
  const sizes = loaderLibraries(managedLoaderSpec(profile, '26.3')).filter(e => !e.bundled).map(e => e.size);
  const f = await setup(t, sizes);
  const total = f.entries.reduce((sum, entry) => sum + entry.size, 0);
  f.stats.send = ({ res, body }) => setTimeout(() => res.end(body), 32);
  for (const parallelism of [2, 1, 4]) {
    if (parallelism !== 2) await f.center.configure({ parallelism });
    const root = await mkdtemp(join(f.root, 'cache-sample-'));
    f.events.length = f.stats.peak = 0;
    const elapsed = [];
    const copies = new Set();
    for (let pass = 0; pass < 2; pass++) {
      const before = performance.now();
      const job = await f.start(root);
      const result = await job.done;
      elapsed.push(Math.round(performance.now() - before));
      assert.equal(job.view().receivedBytes, pass === 0 ? total : 0);
      assert.deepEqual(result, f.entries);
      assert.equal(f.events.length, f.entries.length);
      assert.ok(f.sockets.every(socket => socket.destroyed));
      assert.deepEqual(job.history.map(p => p.bytes), job.history.map(p => p.done));
      assert.ok(job.history.every((p, i, all) => p.phase === 'downloading' && p.total === total &&
        p.bytes <= total && p.bytes >= (all[i - 1]?.bytes ?? 0) && p.libraryCount === result.length));
      const last = job.history.at(-1);
      assert.deepEqual([last.libraryIndex, last.done], [result.length, total]);
      assert.deepEqual([last.libraryVerified, last.libraryReused], [result.length, pass ? result.length : 0]);
      assert.ok(job.history.every((p, i, all) => p.libraryVerified >= (all[i - 1]?.libraryVerified ?? 0) &&
        p.libraryVerified <= result.length && p.libraryReused === (pass ? p.libraryVerified : 0)));
      for (const [i, entry] of result.entries()) {
        const file = join(job.work, entry.path);
        const copy = await lstat(file);
        assert.equal(copy.nlink, 1);
        assert.equal(copy.mode & 0o222, 0);
        assert.notEqual(copy.ino, (await lstat(cachePath(root, entry))).ino);
        assert.ok(!copies.has(copy.ino));
        copies.add(copy.ino);
        assert.deepEqual(await readFile(file), f.bodies[i]);
      }
    }
    const sockets = new Set(f.events.map(e => e.socket)).size;
    t.diagnostic(JSON.stringify({ profile, parallelism, coldMs: elapsed[0], warmMs: elapsed[1],
      total, requests: f.events.length, peak: f.stats.peak, sockets }));
    const expected = parallelism;
    assert.equal(f.stats.peak, expected);
    assert.equal(sockets, expected);
  }
}

for (const profile of ['neoforge', 'forge']) {
  test(profile + ' external sizes: cold and warm TLS plans keep the same pins and private copies', t => replay(t, profile));
}

function stall(f) {
  const finish = new Map();
  f.stats.send = ({ index, res, body }) => {
    const n = (index + 1) * 1024;
    res.writeHead(200, { 'content-length': body.length });
    res.write(body.subarray(0, n));
    finish.set(index, () => res.end(body.subarray(n)));
  };
  return finish;
}

test('warm plans need no permit, mixed plans fetch only missing entries even with a competing operation', async t => {
  const f = await setup(t, [6000, 5000, 4000, 3000]);
  await (await f.start()).done;
  f.events.length = f.stats.peak = 0;
  const signal = AbortSignal.timeout(1500);
  await f.center.acquire(signal);
  await f.center.acquire(signal);
  try {
    const warm = await f.start();
    await waitFor(() => warm.history.at(-1)?.done === 18000);
    await warm.done;
    assert.equal(f.events.length, 0);
  } finally {
    f.center.release();
    f.center.release();
  }
  for (const i of [1, 2]) await rm(join(f.root, 'cache', 'loader-libraries', f.entries[i].sha256), { recursive: true });
  await f.center.acquire(AbortSignal.timeout(1500));
  try {
    f.stats.send = ({ body, res }) => setTimeout(() => res.end(body), 25);
    const mixed = await f.start();
    await mixed.done;
    assert.deepEqual(f.events.map(e => e.index), [1, 2]);
    assert.equal(f.stats.peak, 1);
    assert.equal(mixed.history.at(-1).done, 18000);
    assert.equal(mixed.view().receivedBytes, 9000);
    assert.equal(mixed.history.at(-1).libraryVerified, 4);
    assert.equal(mixed.history.at(-1).libraryReused, 2);
    assert.deepEqual(mixed.view().libraries, { completed: 4, total: 4, verifiedBytes: 18000, receivedBytes: 18000,
      totalBytes: 18000, reusedFiles: 2, reusedBytes: 9000 });
    assert.equal(mixed.view().libraryRate, undefined);
  } finally { f.center.release(); }
});

async function freeSlots(center) {
  const signal = AbortSignal.timeout(1500);
  await center.acquire(signal);
  await center.acquire(signal);
  center.release();
  center.release();
}

async function seed(f, i, body = f.bodies[i]) {
  await mkdir(join(f.root, 'cache', 'loader-libraries', f.entries[i].sha256), { recursive: true, mode: 0o700 });
  await writeFile(cachePath(f.root, f.entries[i]), body, { mode: 0o400 });
}

test('cache gaps keep original library indices across contention, pause and serial re-entry', async t => {
  const f = await setup(t, Array(6).fill(16384));
  for (const i of [1, 3, 5]) await seed(f, i);
  const finish = stall(f);
  await f.center.acquire(AbortSignal.timeout(2000));
  const job = await f.start();
  try {
    await waitFor(() => job.view().bytes === 1024);
    assert.deepEqual(f.events.map(e => e.index), [0]);
    assert.equal(job.view().connections, 1);
    assert.equal(job.view().libraries.reusedFiles, 3);
    assert.equal(job.view().libraries.receivedBytes, 3 * 16384 + 1024);
  } finally { f.center.release(); }
  // No further data on index 0. Index 2 should immediately take the free
  // permit despite cache hits between all three missing files.
  await waitFor(() => job.view().parallelProgress?.[1].bytes === 3072);
  assert.deepEqual(job.view().parallelProgress.map(p => p.index), [1, 3]);
  finish.get(2)();
  await waitFor(() => job.view().parallelProgress?.[1].bytes === 5120);
  assert.deepEqual(job.view().parallelProgress.map(p => p.index), [1, 5]);
  assert.equal(job.history.at(-1).libraryIndex, 1);
  assert.equal(job.view().libraries.completed, 4);
  assert.equal(job.history.at(-1).libraryVerified, 4);
  assert.equal(job.history.at(-1).libraryReused, 3);
  job.control('pause');
  await waitFor(() => f.stats.active === 0);
  await freeSlots(f.center);
  await f.center.configure({ parallelism: 1 });
  f.stats.send = ({ body, res }) => res.end(body);
  job.control('resume');
  assert.deepEqual(await job.done, f.entries);
  assert.deepEqual(f.events.map(e => e.index), [0, 2, 4, 0, 4]);
  assert.equal(f.stats.peak, 2);
  assert.equal(job.view().receivedBytes, 3 * 16384 + 6144);
  assert.deepEqual(job.view().libraries, { total: 6, completed: 6, verifiedBytes: 98304,
    totalBytes: 98304, receivedBytes: 98304, reusedFiles: 3, reusedBytes: 49152 });
  assert.equal(job.history.at(-1).libraryIndex, 6);
  assert.equal(job.history.at(-1).libraryVerified, 6);
  assert.equal(job.history.at(-1).libraryReused, 3);
  for (const [index, entry] of f.entries.entries()) {
    const copy = join(job.work, entry.path);
    assert.deepEqual(await readFile(copy), f.bodies[index]);
    assert.notEqual((await lstat(copy)).ino, (await lstat(cachePath(f.root, entry))).ino);
  }
  await freeSlots(f.center);
});

test('a single missing library before cache hits keeps the cooldown, attempt and final progress', async t => {
  const f = await setup(t, [16000, 12000, 8000, 4000]);
  for (const i of [0, 2, 3]) await seed(f, i);
  f.stats.send = ({ body, res }) => f.events.length === 1
    ? res.writeHead(503, { 'retry-after': '1' }).end() : res.end(body);
  const job = await f.start();
  assert.deepEqual(await job.done, f.entries);
  assert.deepEqual(f.events.map(e => e.index), [1, 1]);
  assert.ok(f.events[1].start - f.events[0].start >= 1000);
  assert.equal(job.view().receivedBytes, 12000);
  assert.equal(job.view().libraries.reusedBytes, 28000);
  assert.equal(job.history.at(-1).libraryIndex, 4);
  assert.equal(job.history.at(-1).done, 40000);
  assert.ok(job.history.some(p => p.done === p.total && p.libraryVerified === 3 && p.libraryReused === 3));
  assert.equal(job.history.at(-1).libraryVerified, 4);
  assert.equal(job.history.at(-1).libraryReused, 3);
  assert.equal(job.history.at(-1).attempt, 2);
});

test('corrupt cache entries between missing dependencies fail verification before speculative GETs', async t => {
  const f = await setup(t, [8192, 8192, 8192]);
  await seed(f, 1, f.bodies[0]);
  const job = await f.start();
  await assert.rejects(job.done, { code: 'HASH_MISMATCH' });
  assert.equal(f.events.length, 0);
  assert.equal(job.view().libraries.completed, 0);
  assert.ok(job.history.every(p => !p.libraryVerified && !p.libraryReused));
  await freeSlots(f.center);
});

test('default lanes refill behind a slow library only after the competing batch and FIFO waiter release', async t => {
  const f = await setup(t, Array(6).fill(16000));
  const finish = stall(f);
  // Admit both operations together, with no speculatively borrowed slots.
  const gate = AbortSignal.timeout(5000);
  await f.center.acquire(gate);
  await f.center.acquire(gate);
  const a = await f.start(f.root, 0, 4);
  const b = await f.start(f.root, 4, 6);
  await waitFor(() => [a, b].every(job => job.history.length && job.view().state === 'queued'));
  f.center.release();
  f.center.release();
  await waitFor(() => finish.has(0) && finish.has(4));
  finish.get(0)();
  await waitFor(() => finish.has(1) && a.view().bytes === 2048);
  finish.get(4)();
  await waitFor(() => finish.has(5));
  assert.equal(f.events.length, 4);
  const turn = f.center.acquire(AbortSignal.timeout(5000));
  finish.get(5)();
  await turn;
  try {
    await b.done;
    assert.equal(a.view().connections, 1);
    assert.equal(f.events.length, 4);
  } finally { f.center.release(); }

  // No further input on library 1 until the whole tail is verified.
  for (const i of [2, 3]) {
    await waitFor(() => finish.has(i) && a.view().libraries.parallelFiles === 2);
    assert.deepEqual(a.view().parallelProgress.map(p => p.index), [2, i + 1]);
    finish.get(i)();
  }
  await waitFor(() => a.view().libraries.completed === 3);
  assert.equal(a.view().libraries.receivedBytes, 48000 + 2048);
  finish.get(1)();
  assert.deepEqual(await a.done, f.entries.slice(0, 4));
  assert.equal(a.view().receivedBytes, 64000);
  assert.equal(b.view().receivedBytes, 32000);
  assert.equal(f.events.length, 6);
  assert.equal(f.stats.peak, 2);
  assert.ok(f.sockets.every(socket => socket.destroyed));
  await freeSlots(f.center);
});

test('one row covers both streams, a faster spare refills, batch pause saves the winner and resumes serially', async t => {
  const f = await setup(t, [16000, 8000, 4000]);
  const finish = stall(f);
  const job = await f.start();
  await waitFor(() => job.history.at(-1)?.bytes === 3072);
  const item = job.view();
  assert.deepEqual([item.phase, item.connections, item.label, item.bytes, item.total, item.attempt],
    ['loader-libraries', 2, '[1 of 3] lib0-1.jar', 1024, 16000, 1]);
  assert.equal(item.pack, undefined);
  assert.equal(item.packRate, undefined);
  assert.equal(item.files, null);
  assert.deepEqual(item.libraries, { completed: 0, total: 3, verifiedBytes: 0, totalBytes: 28000,
    receivedBytes: 3072, parallelFiles: 2 });
  assert.deepEqual(item.parallelProgress, [
    { index: 1, total: 16000, bytes: 1024, attempt: 1 },
    { index: 2, total: 8000, bytes: 2048, attempt: 1 },
  ]);
  item.parallelProgress[0].bytes = 0;
  assert.equal(job.view().parallelProgress[0].bytes, 1024);
  assert.ok(item.libraryRate);
  item.libraries.receivedBytes = 99;
  assert.equal(job.view().libraries.receivedBytes, 3072);
  finish.get(1)();
  await waitFor(() => job.history.at(-1)?.bytes === 8000 + 4096);
  assert.equal(job.history.at(-1).libraryIndex, 1);
  assert.equal(job.view().label, item.label);
  assert.equal(f.center.controlQueue([job.view()], 'pause', 'session'), 1);
  await waitFor(() => f.stats.active === 0);
  await freeSlots(f.center);
  assert.equal(job.view().state, 'paused');
  assert.equal(job.view().pack, undefined);
  assert.equal(job.view().connections, 0);
  assert.equal(job.view().receivedBytes, 12096);
  assert.deepEqual(job.view().libraries, { completed: 1, total: 3, verifiedBytes: 8000,
    totalBytes: 28000, receivedBytes: 12096 });
  assert.equal(job.view().libraryRate, undefined);
  assert.equal(job.view().parallelProgress, undefined);
  assert.equal(f.events.length, 3);
  assert.equal(f.center.controlQueue([job.view()], 'resume', 'other'), 0);
  await f.center.configure({ parallelism: 1 });
  f.stats.peak = 0;
  f.stats.send = ({ body, res }) => res.end(body);
  assert.equal(f.center.controlQueue([job.view()], 'resume', 'session'), 1);
  await job.done;
  assert.deepEqual(f.events.slice(3).map(e => e.index), [0, 2]);
  assert.equal(f.stats.peak, 1);
  assert.ok(job.history.every(p => p.bytes <= 28000));
  assert.equal(job.history.at(-1).bytes, 28000);
  assert.equal(job.view().receivedBytes, 28000 + 4096);
  assert.deepEqual(job.view().libraries, { completed: 3, total: 3, verifiedBytes: 28000,
    totalBytes: 28000, receivedBytes: 28000 });
  assert.ok(f.sockets.every(socket => socket.destroyed));
});

test('another waiter takes the spare permit even if both dependencies stall', async t => {
  const f = await setup(t, [16000, 8000]);
  const finish = stall(f);
  const job = await f.start();
  await waitFor(() => job.history.at(-1)?.bytes === 3072);
  await f.center.acquire(AbortSignal.timeout(3000));
  try {
    assert.equal(job.view().connections, 1);
    assert.equal(job.view().bytes, 1024);
    assert.equal(job.history.at(-1).done, 1024);
    f.stats.send = ({ body, res }) => res.end(body);
    finish.get(0)();
    await job.done;
    assert.equal(f.events.filter(e => e.index === 0).length, 1);
    assert.equal(f.events.filter(e => e.index === 1).length, 2);
    assert.equal(job.history.at(-1).done, 24000);
  } finally { f.center.release(); }
  await freeSlots(f.center);
});

for (const status of [206, 200]) {
  test('a cut retries only its own prefix, HTTP ' + status + ' keeps the total exact', async t => {
    const f = await setup(t, [65536, 2048]);
    let cut;
    f.stats.send = ({ index, res, req, body }) => {
      if (index === 1) return res.end(body);
      if (!cut) {
        cut = res;
        res.writeHead(200, { 'content-length': body.length });
        return res.write(body.subarray(0, 4096));
      }
      assert.equal(req.headers.range, 'bytes=4096-');
      if (status === 200) return res.end(body);
      res.writeHead(206, { 'content-range': 'bytes 4096-65535/65536' });
      res.end(body.subarray(4096));
    };
    const job = await f.start();
    await waitFor(() => job.view().connections === 1 && job.view().bytes === 4096 &&
      job.history.at(-1)?.bytes === 6144);
    cut.destroy();
    await job.done;
    assert.equal(f.events.length, 3);
    assert.equal(f.events.at(-1).index, 0);
    assert.ok(job.history.some(p => p.libraryIndex === 1 && p.attempt === 2));
    assert.ok(job.history.every(p => p.bytes === p.done && p.done <= p.total));
    assert.equal(job.history.at(-1).done, 67584);
    assert.equal(job.view().receivedBytes, status === 206 ? 67584 : 67584 + 4096);
    assert.equal(job.history.at(-1).libraryIndex, 2);
    assert.deepEqual(await readFile(cachePath(f.root, f.entries[0])), f.bodies[0]);
  });
}

for (const lanes of [2, 4]) test('a source cooldown releases ' + lanes + ' lanes, survives quick pause and disables borrowing', async t => {
  const sizes = [16000, 8000, 4096, 2048, 8192, 4096].slice(0, lanes + 2);
  const f = await setup(t, sizes);
  if (lanes === 4) await f.center.configure({ parallelism: 4 });
  const blocked = new Set();
  f.stats.send = ({ index, body, res }) => {
    if (index < lanes && !blocked.has(index)) {
      blocked.add(index);
      return res.writeHead(index % 2 ? 429 : 503, { 'retry-after': '1' }).end();
    }
    setTimeout(() => res.end(body), 25);
  };
  const job = await f.start();
  await waitFor(() => blocked.size === lanes && job.view().retryInMs > 0);
  assert.equal(job.view().connections, 0);
  assert.ok(['rate-limit', 'unavailable'].includes(job.view().retryReason));
  await freeSlots(f.center);
  job.control('pause');
  assert.equal(job.view().retryInMs, undefined);
  job.control('resume');
  f.stats.peak = 0;
  await job.done;
  assert.equal(f.stats.peak, 1);
  assert.deepEqual(f.events.slice(lanes).map(e => e.index), sizes.map((_, i) => i));
  assert.ok(f.events[lanes].start - f.events[lanes - 1].start >= 1000);
  assert.equal(job.history.at(-1).done, sizes.reduce((n, size) => n + size, 0));
  await freeSlots(f.center);
});

for (const width of [2, 4]) test(width + ' streams share the strictest game/daily/global budget and cancellation drains them', async t => {
  const f = await setup(t, Array(width).fill(131072 / width));
  const hour = offset => String((new Date().getHours() + offset + 24) % 24).padStart(2, '0') + ':00';
  await f.center.configure({ parallelism: width, limitKiBps: 512, gameLimitKiBps: 128,
    dailyLimit: { start: hour(-1), end: hour(1), limitKiBps: 256 } });
  assert.equal(f.center.bandwidth.limitKiBps, 256);
  f.center.setGameActive(true);
  const lanes = new Set();
  const limiter = f.center.bandwidth;
  const take = limiter.take.bind(limiter);
  t.mock.method(limiter, 'take', (file, ...args) => {
    assert.equal(limiter.limitKiBps, 128);
    lanes.add(file.lane);
    return take(file, ...args);
  });
  const start = performance.now();
  await (await f.start()).done;
  assert.ok(performance.now() - start >= 900);
  assert.deepEqual(lanes, new Set(f.entries.keys()));
  const root = await mkdtemp(join(f.root, 'cancel-'));
  stall(f);
  const job = await f.start(root);
  await waitFor(() => job.view().connections === width && f.stats.active === width);
  assert.equal(job.view().libraries.parallelFiles, width);
  job.op.controller.abort();
  await assert.rejects(job.done, { code: 'CANCELED' });
  assert.ok(f.sockets.every(socket => socket.destroyed));
  await freeSlots(f.center);
  for (const entry of f.entries) await assert.rejects(lstat(cachePath(root, entry)), { code: 'ENOENT' });
});
