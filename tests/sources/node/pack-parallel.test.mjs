import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dns, { lookup } from 'node:dns/promises';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../../backend/db/database.js';
import { AuditRepository, InstanceRepository } from '../../../backend/db/repositories.js';
import { EventBus } from '../../../backend/server/events.js';
import { OperationService } from '../../../backend/runtime/operations.js';
import { InstanceService } from '../../../backend/runtime/instance-service.js';
import { clientArchive } from '../../../backend/runtime/client-pack/archive.js';
import { commitImport } from '../../../backend/imports/commit.mjs';
import { inspectMrpack } from '../../../backend/imports/mrpack.mjs';
import { TransferCenter, transferFor } from '../../../backend/sources/transfer-center.mjs';
import { runOperation, capacity, numberWaitingTransfers, prioritizeTransfer } from '../../../backend/sources/operations.mjs';
import { fixture } from '../pinned-tls-fixture.mjs';
import { waitFor } from '../transfer-fixture.mjs';

const KiB = 1024;
const hash = (data, algorithm) => createHash(algorithm).update(data).digest('hex');
const rootUrl = 'https://cdn.modrinth.com/data/private/';
function entry(id, body) {
  return { path: 'mods/private-' + id + '.jar', fileSize: body.length,
    hashes: { sha1: hash(body, 'sha1'), sha512: hash(body, 'sha512') },
    downloads: [rootUrl + id + '.jar'] };
}

// Replace DNS and the TCP dial only. Use the regular PackConnections,
// providers, queue, managed import transaction, port reservation and cache.
async function setup(t, count = 4, size = 64 * KiB, tlsOptions) {
  const bodies = Array.from({ length: count }, (_, i) => Buffer.alloc(size + i, i + 1));
  const entries = bodies.map((body, i) => entry(i, body));
  const lookupMock = t.mock.method(dns, 'lookup', async host => {
    assert.equal(host, 'cdn.modrinth.com');
    return [{ address: '93.184.216.34', family: 4 }];
  });
  syncBuiltinESMExports();
  assert.equal(lookup, lookupMock);
  let db, operations;
  t.after(async () => {
    await Promise.all((operations?.beginShutdown() ?? []).map(op => op.done));
    db?.close();
    lookupMock.mock.restore();
    syncBuiltinESMExports();
  });
  const events = [];
  const stats = { active: 0, peak: 0, serve: ({ body, res }) => res.end(body) };
  const { root, sockets } = await fixture(t, (req, res) => {
    const index = Number(req.url.split('/').at(-1).split('.')[0]);
    const record = { index, range: req.headers.range, socket: req.socket, start: performance.now() };
    events.push(record);
    stats.peak = Math.max(stats.peak, ++stats.active);
    res.on('close', () => { --stats.active; record.end = performance.now(); });
    stats.serve({ index, res, req, body: bodies[index] });
  }, tlsOptions);
  db = openDatabase(join(root, 'meta.db'), fileURLToPath(new URL('../../../backend/db/migrations/', import.meta.url)));
  const bus = new EventBus();
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ db, dataDir: root, instances, audit, bus });
  const center = new TransferCenter(root);
  await center.initialize();
  operations = new OperationService({ db, bus, transfers: center });
  const services = { operations, instanceService, instances, audit, bus };
  const rows = () => db.prepare('SELECT id,state,server_port AS port FROM instance').all();
  const locks = () => db.prepare('SELECT * FROM instance_lock').all();
  const staging = () => readdir(join(root, 'instances', '.staging'));
  let serial = 0;
  const view = op => center.list().find(row => row.id === op.id);
  async function start(selected = entries, edit) {
    const name = 'Test' + ++serial;
    const archive = join(root, name + '.mrpack');
    await writeFile(archive, clientArchive({ minecraft: '1.21.4', 'fabric-loader': '0.16.10' }, selected).archive);
    const plan = { ...await inspectMrpack(archive), planId: name };
    assert.deepEqual(plan.blockers, []);
    edit?.(plan.files);
    const samples = [];
    let commits = 0;
    const op = runOperation({ kind: 'import.commit', services, remoteFile: true, run: ctx => commitImport({
      services, plan, name, signal: ctx.signal, confirmed: true, managedLaunch: true,
      onProgress(progress) {
        ctx.progress(progress);
        samples.push({ ...view(op), progress });
      },
      beginCommit() { ctx.beginCommit(); commits++; },
    }) });
    const done = async () => {
      await op.done;
      assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
      assert.equal(commits, 1);
      assert.deepEqual(locks(), []);
      assert.deepEqual(await staging(), []);
      return view(op);
    };
    return { op, samples, view: () => view(op), done };
  }
  async function unpublished() {
    assert.deepEqual(rows(), []);
    assert.deepEqual(locks(), []);
    assert.deepEqual(await staging(), []);
    assert.deepEqual(await readdir(join(root, 'instances')), ['.staging']);
    assert.equal(capacity().active, 0);
    assert.ok(sockets.every(socket => socket.destroyed));
    // Neither file permit leaked.
    const signal = AbortSignal.timeout(1000);
    await center.acquire(signal);
    await center.acquire(signal);
    center.release();
    center.release();
  }
  return { root, center, operations, stats, events, bodies, entries, sockets, start, rows, locks, staging, unpublished };
}

test('cold TLS import: 1 stays serial, 2 and 4 use two independent pinned connections and the same manifest', async t => {
  const f = await setup(t, 20);
  const elapsed = [];
  let manifest;
  f.stats.serve = ({ body, res }) => setTimeout(() => res.end(body), 48);
  for (const parallelism of [1, 2, 4]) {
    await f.center.configure({ parallelism });
    f.stats.peak = 0;
    f.events.length = 0;
    const now = performance.now();
    const job = await f.start();
    const row = await job.done();
    elapsed.push(Math.round(performance.now() - now));
    const expected = parallelism === 1 ? 1 : 2;
    assert.equal(f.stats.peak, expected);
    assert.equal(new Set(f.events.map(e => e.socket)).size, expected);
    assert.equal(f.events.length, 20);
    assert.equal(row.pack.completed, 20);
    assert.equal(row.pack.parallelFiles, undefined);
    assert.equal(row.pack.receivedBytes, row.pack.totalBytes);
    assert.equal(job.samples.some(sample => sample.pack.parallelFiles === 2), expected === 2);
    assert.equal(row.connections, 0);
    const path = join(f.root, 'instances', job.op.result.instanceId);
    const record = JSON.parse(await readFile(join(path, '.mc-import.json')));
    assert.deepEqual(record.files.map(x => x.path), f.entries.map(x => x.path).sort((a, b) => a.localeCompare(b)));
    manifest ??= record.manifestSha256;
    assert.equal(record.manifestSha256, manifest);
    assert.ok(f.sockets.every(socket => socket.destroyed));
    assert.doesNotMatch(JSON.stringify(job.samples), /private|https|\.jar|\.mrpack/);
    let done = 0;
    for (const sample of job.samples) {
      assert.ok(sample.progress.done >= done && sample.progress.done <= 20);
      assert.equal(sample.pack.completed, sample.progress.done);
      assert.ok(sample.pack.receivedBytes <= row.pack.totalBytes);
      assert.ok(sample.connections <= 2);
      done = sample.progress.done;
    }
  }
  t.diagnostic('serial / 2 / 4 ms: ' + elapsed.join(' / ') + ', 20 mods, 48 ms per response');
  assert.equal(f.rows().length, 3);
});

function stall(f) {
  const responses = new Map();
  f.stats.serve = ({ index, res, body }) => {
    const offset = (index + 1) * KiB;
    res.writeHead(200, { 'content-length': body.length });
    res.write(body.subarray(0, offset));
    responses.set(index, () => res.end(body.subarray(offset)));
  };
  return responses;
}

test('out-of-order verification refills the idle lane, keeps one primary file and never mixes counters', async t => {
  const f = await setup(t);
  const responses = stall(f);
  const { view, done, samples } = await f.start();
  await waitFor(() => view().pack?.receivedBytes === 3 * KiB);
  assert.deepEqual([view().bytes, view().total, view().attempt], [KiB, f.bodies[0].length, 1]);
  assert.deepEqual([view().connections, view().pack.parallelFiles], [2, 2]);
  assert.deepEqual(view().parallelProgress, [
    { index: 1, total: f.bodies[0].length, bytes: KiB, attempt: 1 },
    { index: 2, total: f.bodies[1].length, bytes: 2 * KiB, attempt: 1 },
  ]);
  assert.equal(view().pack.verifiedBytes, 0);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.locks(), []);
  for (const index of [1, 2]) {
    responses.get(index)();
    await waitFor(() => view().pack?.completed === index && view().pack.parallelFiles === 2 &&
      view().pack.receivedBytes === view().pack.verifiedBytes + KiB * (index + 3));
    assert.equal(view().bytes, KiB);
    assert.equal(view().total, f.bodies[0].length);
    assert.equal(view().files.completed, index);
    assert.equal(f.events.length, index + 2);
  }
  responses.get(0)();
  await waitFor(() => view().pack?.completed === 3);
  assert.equal(view().pack.parallelFiles, undefined);
  assert.equal(view().parallelProgress, undefined);
  assert.equal(view().connections, 1);
  assert.deepEqual([view().bytes, view().total, view().attempt], [4 * KiB, f.bodies[3].length, 1]);
  responses.get(3)();
  const result = await done();
  assert.equal(result.pack.completed, 4);
  for (const sample of samples) {
    if (!sample.progress.bytes) continue;
    assert.equal(sample.progress.bytes, sample.bytes);
    assert.equal(sample.progress.fileTotalBytes, sample.total);
    assert.equal(sample.progress.attempt, sample.attempt);
  }
});

test('two simultaneous streams share one live game cap and meter; batch pause parks exactly one worker', async t => {
  const f = await setup(t, 2, 1024 * KiB);
  await f.center.configure({ parallelism: 4, limitKiBps: 1024, gameLimitKiBps: 256 });
  f.center.setGameActive(true);
  const { view, done, op } = await f.start();
  await waitFor(() => view().pack?.receivedBytes >= 24 * KiB);
  const start = performance.now();
  const initial = view().pack.receivedBytes;
  await sleep(1650);
  const current = view();
  const rate = (current.pack.receivedBytes - initial) / (performance.now() - start) * 1000 / KiB;
  t.diagnostic('pack cap 256 KiB/s, received ' + rate.toFixed(1) + ', meter ' + (current.packRate.speed / KiB).toFixed(1));
  assert.ok(rate >= 190 && rate <= 280);
  assert.equal(current.pack.parallelFiles, 2);
  assert.ok(current.packRate.speed / KiB >= 180 && current.packRate.speed / KiB <= 300);
  assert.ok(current.bytes >= current.pack.receivedBytes * 0.4 && current.bytes <= current.pack.receivedBytes * 0.6);
  assert.equal(f.center.controlQueue(f.center.list(), 'pause', 'admin'), 1);
  const frozen = view().pack;
  await waitFor(() => capacity().active === 0 && f.stats.active === 0);
  assert.equal(view().state, 'paused');
  assert.equal(view().connections, 0);
  assert.equal(view().pack.parallelFiles, undefined);
  assert.deepEqual(view().pack, frozen);
  assert.equal(f.center.controlQueue(f.center.list('other'), 'resume', 'other'), 0);
  assert.deepEqual(f.rows(), []);
  f.center.setGameActive(false);
  await f.center.configure({ limitKiBps: 0 });
  assert.equal(f.center.controlQueue(f.center.list('admin'), 'resume', 'admin'), 1);
  const result = await done();
  assert.equal(result.pack.verifiedBytes, result.pack.totalBytes);
  assert.equal(f.events.length, 4);
  assert.equal(f.operations.runs.size, 1);
  assert.equal(result.id, op.id);
});

for (const mode of ['cancel', 'shutdown', 'mismatch']) {
  test(mode + ' stops both files before cleanup, leaves no locks, rows, ports, sockets, queue or staged output', async t => {
    const f = await setup(t);
    stall(f);
    let corrupt;
    const serve = f.stats.serve;
    f.stats.serve = arg => {
      serve(arg);
      if (arg.index === 1) corrupt = () => arg.res.end(Buffer.alloc(arg.body.length - 2 * KiB));
    };
    const { op, view } = await f.start();
    await waitFor(() => view().pack?.receivedBytes === 3 * KiB);
    if (mode === 'cancel') f.operations.cancel(op.id);
    if (mode === 'shutdown') f.operations.beginShutdown();
    if (mode === 'mismatch') corrupt();
    await op.done;
    assert.equal(op.state, mode === 'mismatch' ? 'failed' : 'cancelled');
    if (mode === 'mismatch') assert.equal(op.error.code, 'HASH_MISMATCH');
    assert.equal(f.events.length, 2);
    assert.equal(view().pack.receivedBytes, 0);
    assert.equal(view().pack.parallelFiles, undefined);
    await f.unpublished();
  });
}

test('a real transfer already holding a slot prevents borrowing; a new waiter gets the first released permit', async t => {
  const f = await setup(t, 5);
  const responses = stall(f);
  const peer = () => f.operations.create({ kind: 'core.library.download' });
  const hold = (op, gate) => f.operations.start(op, ({ signal }) => transferFor(signal).run(1, null, async () => {
    await gate.promise;
    return { size: 1 };
  }));
  const old = peer();
  const oldGate = Promise.withResolvers();
  const newGate = Promise.withResolvers();
  try {
    hold(old, oldGate);
    await waitFor(() => transferFor(old.controller.signal).status === 'downloading');
    const { view, done } = await f.start();
    await waitFor(() => view().pack?.receivedBytes === KiB);
    assert.equal(f.events.length, 1);
    assert.equal(view().pack.parallelFiles, undefined);
    oldGate.resolve();
    await old.done;
    responses.get(0)();
    await waitFor(() => view().pack?.parallelFiles === 2 && responses.has(2));
    const waiting = peer();
    hold(waiting, newGate);
    const status = () => transferFor(waiting.controller.signal).status;
    await waitFor(() => status() === 'queued');
    responses.get(1)();
    await waitFor(() => status() === 'downloading');
    assert.equal(view().connections, 1);
    assert.equal(view().pack.parallelFiles, undefined);
    responses.get(2)();
    await waitFor(() => responses.has(3));
    assert.equal(f.events.length, 4);
    assert.equal(view().connections, 1);
    newGate.resolve();
    await waiting.done;
    responses.get(3)();
    await waitFor(() => responses.has(4));
    responses.get(4)();
    await done();
    assert.equal(f.events.length, 5);
  } finally {
    oldGate.resolve();
    newGate.resolve();
  }
});

test('stalled secondary yields to a waiting transfer and is retried as a primary only once', async t => {
  const f = await setup(t, 2);
  const responses = stall(f);
  const { view, done } = await f.start();
  await waitFor(() => view().pack?.receivedBytes === 3 * KiB);
  const start = performance.now();
  await f.center.acquire(AbortSignal.timeout(3000));
  try {
    assert.ok(performance.now() - start < 2500);
    assert.equal(view().connections, 1);
    assert.equal(view().pack.receivedBytes, KiB);
    f.stats.serve = ({ res, body }) => res.end(body);
    responses.get(0)();
    await done();
    assert.equal(f.events.filter(e => e.index === 0).length, 1);
    assert.equal(f.events.filter(e => e.index === 1).length, 2);
  } finally { f.center.release(); }
});

for (const status of [206, 200]) {
  test('disconnect retries only one mod, ' + status + ' response replaces its counters without double counting', async t => {
    const f = await setup(t, 2);
    const holds = stall(f);
    const serve = f.stats.serve;
    let cut;
    let finish;
    f.stats.serve = entry => {
      const { index, req, res, body } = entry;
      if (!req.headers.range) {
        serve(entry);
        if (index === 0) cut = () => res.destroy();
        return;
      }
      const start = status === 206 ? KiB : 0;
      res.writeHead(status, {
        'content-length': body.length - start,
        ...(start ? { 'content-range': 'bytes ' + start + '-' + (body.length - 1) + '/' + body.length } : {}),
      });
      res.write(body.subarray(start, 5 * KiB));
      finish = () => res.end(body.subarray(5 * KiB));
    };
    const { view, done, samples } = await f.start();
    await waitFor(() => view().pack?.receivedBytes === 3 * KiB);
    cut();
    await waitFor(() => view().connections === 1);
    assert.equal(view().pack.parallelFiles, undefined);
    assert.deepEqual([view().bytes, view().total, view().attempt], [2 * KiB, f.bodies[1].length, 1]);
    await waitFor(() => view().pack.receivedBytes === 7 * KiB);
    assert.deepEqual([view().bytes, view().total, view().attempt], [5 * KiB, f.bodies[0].length, 2]);
    assert.equal(view().pack.parallelFiles, 2);
    assert.equal(f.events.length, 3);
    assert.equal(f.events.at(-1).index, 0);
    assert.equal(f.events.at(-1).range, 'bytes=1024-');
    finish();
    holds.get(1)();
    const result = await done();
    assert.equal(result.pack.verifiedBytes, result.pack.totalBytes);
    for (const { pack } of samples) {
      assert.ok(pack.verifiedBytes <= pack.receivedBytes && pack.receivedBytes <= pack.totalBytes);
    }
  });
}

test('same SHA in different targets uses independent verified copies, cold, mixed and hot all keep a single task', async t => {
  const f = await setup(t, 4);
  await f.center.configurePackCache(true, () => true);
  const [one, two, three, four] = f.entries;
  const twin = { ...one, path: 'mods/duplicate-content.jar' };
  const selected = [one, twin, two, three];
  const cold = await f.start(selected);
  const first = await cold.done();
  assert.deepEqual(f.events.map(e => e.index).sort(), [0, 1, 2]);
  assert.equal(first.pack.reusedFiles, 1);
  assert.equal(first.pack.reusedBytes, one.fileSize);
  const path = join(f.root, 'instances', cold.op.result.instanceId);
  const owned = await Promise.all([one, twin].map(file => lstat(join(path, file.path))));
  assert.notEqual(owned[0].ino, owned[1].ino);
  assert.ok(owned.every(st => st.nlink === 1));
  assert.deepEqual(await readFile(join(path, twin.path)), f.bodies[0]);
  const mixed = await f.start([...selected, four]);
  const second = await mixed.done();
  assert.equal(f.events.length, 4);
  assert.equal(second.pack.reusedFiles, 4);
  assert.equal(second.pack.reusedBytes, first.pack.totalBytes);
  assert.ok(mixed.samples.every(s => s.connections <= 1 && !s.pack.parallelFiles));
  const hot = await f.start(f.entries);
  const third = await hot.done();
  assert.equal(f.events.length, 4);
  assert.equal(third.pack.reusedFiles, 4);
  assert.equal(third.pack.reusedBytes, third.pack.totalBytes);
  assert.equal(third.pack.receivedBytes, third.pack.totalBytes);
  assert.ok(hot.samples.every(s => !s.connections && !s.pack.parallelFiles && !s.speed && !s.packRate));
  assert.equal(f.rows().length, 3);
});

test('ambiguous, duplicate and parent/child paths fail before either body is fetched', async t => {
  const f = await setup(t, 2);
  for (const name of ['mods/private-0.jar', 'MODS/private-0.JAR', 'mods/private-0.jar/x', 'mods', '.SOURCE.MRPACK']) {
    const { op } = await f.start(f.entries, files => { files[1].path = name; });
    await op.done;
    assert.equal(op.state, 'failed');
    assert.equal(op.error.code, 'MRPACK_DUPLICATE_PATH');
    assert.equal(f.events.length, 0);
    await f.unpublished();
  }
});

test('pausing after verification retries only the unfinished body; resumed serial setting prevents borrowing', async t => {
  const f = await setup(t, 4);
  const responses = stall(f);
  const { op, view, done } = await f.start();
  await waitFor(() => view().pack?.receivedBytes === 3 * KiB);
  responses.get(1)();
  await waitFor(() => view().pack.completed === 1 && view().pack.receivedBytes === f.bodies[1].length + 4 * KiB);
  f.center.control(op.id, 'pause');
  await waitFor(() => capacity().active === 0);
  await f.center.configure({ parallelism: 1 });
  f.stats.peak = 0;
  f.stats.serve = ({ res, body }) => setTimeout(() => res.end(body), 15);
  f.center.control(op.id, 'resume');
  const result = await done();
  assert.equal(f.stats.peak, 1);
  assert.equal(f.events.filter(e => e.index === 1).length, 1);
  assert.equal(result.pack.verifiedBytes, result.pack.totalBytes);
  assert.equal(result.pack.completed, 4);
});


test('unknown sizes, weak pins and non-canonical URLs form serial barriers between eligible files', async t => {
  const f = await setup(t, 7, 64 * KiB, { isolatedRequests: true });
  f.stats.serve = ({ body, res }) => setTimeout(() => res.end(body), 10);
  const job = await f.start(f.entries, files => {
    files[1].size = null;
    files[3].sha512 = null;
    files[5].downloads[0] += '?v=1';
  });
  const { pack } = await job.done();
  assert.equal(f.stats.peak, 1);
  assert.equal(pack.completed, 7);
  assert.equal(pack.totalBytes, null);
  assert.deepEqual(f.events.map(e => e.index), [0, 1, 2, 3, 4, 5, 6]);
  assert.ok(job.samples.every(s => s.pack.parallelFiles === undefined));
  assert.equal(new Set(f.events.map(e => e.socket)).size, 4);
});

test('two parallel pack operations never borrow a third slot, even with identical hashes', async t => {
  const f = await setup(t, 8);
  await f.center.configurePackCache(true, () => true);
  f.stats.serve = ({ body, res }) => setTimeout(() => res.end(body), 45);
  const jobs = await Promise.all([f.start(), f.start()]);
  await Promise.all(jobs.map(j => j.op.done));
  const results = await Promise.all(jobs.map(j => j.done()));
  assert.equal(f.stats.peak, 2);
  assert.equal(f.rows().length, 2);
  assert.notEqual(jobs[0].op.result.instanceId, jobs[1].op.result.instanceId);
  assert.equal(f.events.length + results.reduce((n, r) => n + (r.pack.reusedFiles ?? 0), 0), 16);
  assert.equal((await f.center.packCacheStatus(() => true)).files, 8);
  for (const j of jobs) {
    for (const [i, entry] of f.entries.entries()) {
      const dest = join(f.root, 'instances', j.op.result.instanceId, entry.path);
      assert.deepEqual(await readFile(dest), f.bodies[i]);
      assert.equal((await lstat(dest)).nlink, 1);
    }
  }
});

test('429 while borrowing yields to a waiter, respects cooldown and disables further borrowing in this import', async t => {
  const f = await setup(t, 5);
  const held = stall(f);
  const serve = f.stats.serve;
  let throttled;
  f.stats.serve = arg => {
    if (arg.index === 1 && !throttled) {
      throttled = performance.now();
      arg.res.writeHead(429, { 'retry-after': 2 });
      arg.res.end();
    } else if (arg.index === 0) serve(arg);
    else setTimeout(() => arg.res.end(arg.body), 20);
  };
  const { view, done } = await f.start();
  await waitFor(() => throttled && view().pack?.receivedBytes === KiB && view().connections === 1);
  assert.equal(view().retryReason, undefined);
  assert.equal(view().retryInMs, undefined);
  assert.equal(capacity().active, 1);
  await f.center.acquire(AbortSignal.timeout(1700));
  f.center.release();
  held.get(0)();
  await done();
  const next = f.events.filter(e => e.index === 1);
  assert.equal(next.length, 2);
  assert.ok(next[1].start - throttled >= 1995);
  assert.equal(f.events.length, 6);
  const rest = f.events.slice(2);
  for (const [i, event] of rest.entries()) {
    if (i) assert.ok(rest[i - 1].end <= event.start);
  }
});

test('both throttled TLS lanes release their worker and file permits, then resume the same visits once', async t => {
  const f = await setup(t, 4);
  const blocked = new Map();
  f.stats.serve = ({ index, res, body }) => {
    if (index < 2 && !blocked.has(index)) {
      blocked.set(index, performance.now());
      res.writeHead(index ? 429 : 503, { 'retry-after': index ? '2' : '1' });
      res.end();
    } else res.end(body);
  };
  const job = await f.start();
  await waitFor(() => blocked.size === 2 && capacity().active === 0 && job.view().retryInMs > 0);
  assert.equal(job.view().retryReason, 'rate-limit');
  assert.equal(job.view().connections, 0);
  const signal = AbortSignal.timeout(500);
  await f.center.acquire(signal);
  await f.center.acquire(signal);
  f.center.release();
  f.center.release();
  f.center.control(job.op.id, 'pause');
  assert.equal(job.view().retryReason, undefined);
  f.center.control(job.op.id, 'resume');
  await sleep(60);
  assert.equal(f.events.length, 2);
  assert.equal(job.view().state, 'retrying');
  assert.equal(capacity().active, 0);
  const result = await job.done();
  const rest = f.events.slice(2);
  assert.ok(rest[0].start - blocked.get(1) >= 2000);
  assert.deepEqual(rest.map(event => event.index), [0, 1, 2, 3]);
  assert.equal(f.rows().length, 1);
  assert.equal(result.pack.completed, 4);
  assert.equal(result.pack.verifiedBytes, result.pack.totalBytes);
  assert.equal(result.retryInMs, undefined);
  assert.equal(result.retryReason, undefined);
  assert.ok(job.samples.every(sample => sample.attempt <= 2));
});

test('a waiting TLS lane drains on cancellation or a sibling failure, without an extra GET or publication', async t => {
  for (const mode of ['cancel', 'fail']) {
    const f = await setup(t, 2);
    let fail;
    f.stats.serve = ({ index, res, body }) => {
      if (mode === 'fail' && index === 0) {
        fail = () => res.end(Buffer.alloc(body.length, 17));
      } else {
        res.writeHead(503, { 'retry-after': '60' });
        res.end();
      }
    };
    const job = await f.start();
    if (mode === 'cancel') {
      await waitFor(() => job.view().retryReason === 'unavailable');
      f.operations.cancel(job.op.id);
    } else {
      await waitFor(() => fail && f.events.length === 2 && f.stats.active === 1);
      fail();
    }
    await job.op.done;
    assert.equal(job.op.state, mode === 'cancel' ? 'cancelled' : 'failed');
    if (mode === 'fail') assert.equal(job.op.error.code, 'HASH_MISMATCH');
    assert.equal(f.events.length, 2);
    assert.equal(job.view().retryInMs, undefined);
    await f.unpublished();
  }
});

test('a quick pause with one live TLS stream and one cooling stream retains the shared deadline', async t => {
  const f = await setup(t, 2);
  const first = new Set();
  let refused;
  f.stats.serve = ({ index, res, body }) => {
    if (first.has(index)) return res.end(body);
    first.add(index);
    if (index === 0) {
      res.writeHead(200, { 'content-length': body.length });
      res.write(body.subarray(0, KiB));
    } else {
      refused = performance.now();
      res.writeHead(429, { 'retry-after': '1' });
      res.end();
    }
  };
  const job = await f.start();
  await waitFor(() => refused && job.view().pack?.receivedBytes === KiB && job.view().connections === 1);
  f.center.control(job.op.id, 'pause');
  f.center.control(job.op.id, 'resume');
  await waitFor(() => job.view().retryReason === 'rate-limit');
  assert.equal(capacity().active, 0);
  assert.equal(f.events.length, 2);
  const result = await job.done();
  assert.equal(f.events.length, 4);
  assert.ok(f.events[2].start - refused >= 1000);
  assert.equal(result.pack.completed, 2);
  assert.equal(f.rows().length, 1);
});


test('a file at the 8 MiB boundary uses the existing range fallback, never a second pack file', async t => {
  const f = await setup(t, 3, 64 * KiB, { isolatedRequests: true });
  f.bodies[1] = Buffer.alloc(8 * 1024 * KiB, 93);
  f.entries[1] = entry(1, f.bodies[1]);
  // This host intentionally ignores Range, requiring the original 200 path.
  f.stats.serve = ({ body, res }) => setTimeout(() => res.end(body), 30);
  const job = await f.start();
  const { pack } = await job.done();
  assert.ok(f.events.some(e => e.index === 1 && e.range));
  assert.equal(f.events[0].index, 0);
  assert.equal(f.events.at(-1).index, 2);
  assert.ok(f.events.slice(1, -1).every(e => e.index === 1));
  assert.ok(job.samples.every(s => s.pack.parallelFiles === undefined));
  assert.equal(pack.verifiedBytes, pack.totalBytes);
  assert.equal(pack.completed, 3);
});

test('cancelling a competing waiter does not interrupt either borrowed stream', async t => {
  const f = await setup(t, 2);
  const responses = stall(f);
  const { view, done } = await f.start();
  await waitFor(() => view().pack?.receivedBytes === 3 * KiB);
  const pending = new AbortController();
  const turn = f.center.acquire(pending.signal);
  pending.abort();
  await assert.rejects(turn, { name: 'AbortError' });
  await sleep(850);
  assert.equal(view().pack.parallelFiles, 2);
  responses.get(0)();
  responses.get(1)();
  await done();
  assert.equal(f.events.length, 2);
});


test('a resumed pack rejoining the source worker queue keeps its visible position and can be prioritized', async t => {
  const f = await setup(t, 2);
  const responses = stall(f);
  const job = await f.start();
  await waitFor(() => job.view().pack?.receivedBytes === 3 * KiB);
  f.center.control(job.op.id, 'pause');
  await waitFor(() => capacity().active === 0);
  const hold = () => {
    const gate = Promise.withResolvers();
    const op = runOperation({ kind: 'core.library.download', remoteFile: true, services: { operations: f.operations },
      run: () => gate.promise });
    return { release: gate.resolve, done: op.done, id: op.id };
  };
  const peers = [hold(), hold(), hold()];
  try {
    await waitFor(() => capacity().queued === 1);
    f.center.control(job.op.id, 'resume');
    await waitFor(() => capacity().queued === 2);
    const position = () => {
      const tasks = f.center.list();
      numberWaitingTransfers(f.center, tasks);
      return tasks.find(task => task.id === job.op.id).queuePosition;
    };
    assert.equal(position(), 2);
    assert.equal(prioritizeTransfer(f.center, f.center.list(), job.op.id), true);
    assert.equal(position(), 1);
    peers[0].release();
    await peers[0].done;
    await waitFor(() => f.events.length === 4 && job.view().pack.parallelFiles === 2);
    assert.equal(capacity().queued, 1);
    assert.equal(position(), undefined);
    assert.equal(prioritizeTransfer(f.center, f.center.list(), job.op.id), false);
    responses.get(0)();
    responses.get(1)();
    await job.done();
  } finally {
    for (const peer of peers) peer.release();
    await Promise.all(peers.map(peer => peer.done));
  }
  assert.deepEqual(capacity(), { active: 0, queued: 0, pending: 0, maxActive: 2, maxQueue: 16 });
});


test('failure drains a sibling before rollback, and a later import reuses only previously verified files', async t => {
  const f = await setup(t, 4);
  await f.center.configurePackCache(true, () => true);
  const held = stall(f);
  let corrupt;
  const serve = f.stats.serve;
  f.stats.serve = arg => {
    if (arg.index === 2) corrupt = () => arg.res.end(Buffer.alloc(arg.body.length));
    else serve(arg);
  };
  const failed = await f.start();
  await waitFor(() => failed.view().pack?.receivedBytes === 3 * KiB);
  held.get(0)();
  await waitFor(() => corrupt && failed.view().pack.verifiedBytes === f.bodies[0].length);
  corrupt();
  await failed.op.done;
  assert.equal(failed.op.state, 'failed');
  assert.equal(failed.op.error.code, 'HASH_MISMATCH');
  assert.equal(failed.view().pack.receivedBytes, f.bodies[0].length);
  assert.equal((await f.center.packCacheStatus(() => true)).files, 1);
  await f.unpublished();
  f.events.length = 0;
  f.stats.serve = ({ res, body }) => res.end(body);
  const retry = await f.start();
  const { pack } = await retry.done();
  assert.equal(pack.reusedFiles, 1);
  assert.equal(pack.reusedBytes, f.bodies[0].length);
  assert.deepEqual(f.events.map(e => e.index).sort(), [1, 2, 3]);
  assert.equal(f.rows().length, 1);
});
