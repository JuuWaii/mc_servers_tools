import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ERRORS } from '../../../backend/core/errors.js';
import { importMrpack } from '../../../backend/imports/import.mjs';
import { inspectMrpack } from '../../../backend/imports/mrpack.mjs';
import { clientArchive } from '../../../backend/runtime/client-pack/archive.js';
import { createApp } from '../../../backend/server/app.js';
import { EventBus } from '../../../backend/server/events.js';
import { downloadWithRetries } from '../../../backend/sources/verified-transfer.mjs';
import { downloadVerified } from '../../../backend/sources/http.mjs';
import { TransferCenter, transferFor } from '../../../backend/sources/transfer-center.mjs';
import { fixture, resolver, waitFor } from '../transfer-fixture.mjs';

const first = Buffer.from('abc');
const second = Buffer.from('defghij');
const hash = (body, algorithm) => createHash(algorithm).update(body).digest('hex');

async function setup(t, { missingSize = false, optional = true } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pack-progress-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const archive = join(dataDir, 'private.mrpack');
  const inputs = new Map();
  function entry(name, body, server, known) {
    const url = 'https://cdn.modrinth.com/data/private/' + name + '.jar';
    inputs.set(url, body);
    return { path: 'mods/private-' + name + '.jar', env: { client: 'required', server },
      hashes: { sha1: hash(body, 'sha1'), sha512: hash(body, 'sha512') }, downloads: [url],
      ...(known ? { fileSize: body.length } : {}) };
  }
  const files = [entry('one', first, 'required', true), entry('client', Buffer.alloc(29), 'unsupported', true),
    entry('skip', Buffer.alloc(47), 'optional', false), entry('two', second, 'optional', !missingSize)];
  await writeFile(archive, clientArchive({ minecraft: '1.21.4' }, files).archive);
  const plan = await inspectMrpack(archive);
  assert.deepEqual(plan.blockers, []);
  const center = new TransferCenter(dataDir);
  await center.initialize();
  const op = { kind: 'import.commit', id: 'test', instanceId: null, state: 'running', progress: { phase: 'pack-download' },
    controller: new AbortController(), cancellable: true };
  center.register(op);
  const signal = op.controller.signal;
  const task = transferFor(signal);
  const view = () => task.view();
  const progress = [];
  const samples = [];
  const requests = [];
  async function run(serve = body => ({ status: 200, headers: {}, stream: [body] })) {
    return importMrpack({
      dataDir, plan, signal, instanceId: 'target', confirmed: true,
      includeOptional: new Set(optional ? [files[3].path, files[1].path] : []),
      onProgress(p) {
        op.progress = p;
        progress.push({ ...p });
        samples.push(view());
      },
      // Real single-stream writes, hashing and retry logic; no external requests.
      downloadImpl: (url, opts) => downloadVerified(url, {
        ...opts, resolver,
        requestImpl: async (_, { headers }) => {
          const body = inputs.get(url);
          requests.push({ size: body.length, range: headers.range });
          return serve(body, requests.length, headers);
        },
        onProgress(bytes, total) {
          opts.onProgress(bytes, total);
          samples.push(view());
        },
        onVerifying() {
          opts.onVerifying();
          samples.push(view());
        },
      }),
      async fsyncDirImpl() {
        op.progress = { phase: 'committing' };
        samples.push(view());
      },
    });
  }
  return { dataDir, center, op, task, view, progress, samples, requests, run };
}

const pack = (completed, verifiedBytes, receivedBytes, totalBytes = 10) =>
  ({ completed, total: 2, verifiedBytes, receivedBytes, totalBytes });

test('a pending write from an aborted round cannot advance paused progress', async t => {
  const { task, dataDir, view } = await setup(t);
  const received = [];
  task.beginPack([{ size: 20 }, { size: 40 }]);
  let rounds = 0;
  let parked;
  const paused = new Promise(resolve => { parked = resolve; });
  const delivery = downloadWithRetries('https://cdn.modrinth.com/test', {
    signal: task.signal, dest: join(dataDir, 'test'), size: 20,
    onProgress: n => received.push(n),
    async downloadImpl(_, { onProgress, signal }) {
      if (++rounds === 1) {
        onProgress(8, 20);
        task.control('pause');
        // An asynchronous filesystem write completes after the pause.
        onProgress(20, 20);
        parked();
        signal.throwIfAborted();
      }
      onProgress(20, 20);
      return { size: 20 };
    },
  });
  await paused;
  const frozen = view();
  const callbacks = received.slice();
  task.control('resume');
  await delivery;
  assert.equal(frozen.state, 'paused');
  assert.equal(frozen.pack.receivedBytes, 8);
  assert.deepEqual(callbacks, [8]);
  assert.equal(view().pack.receivedBytes, 20);
  assert.deepEqual(received, [8, 20]);
  assert.equal(rounds, 2);
});

test('announcing a retry before progress must not reuse speed from a prior attempt', async t => {
  const { task, view } = await setup(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  task.beginPack([{ size: 4000 }, { size: 10000 }]);
  await task.run(4000, null, async () => {
    task.measure(1000, 4000);
    now = 1000;
    task.measure(2000, 4000);
    assert.equal(view().packRate.speed, 1000);
    task.status = 'retrying';
    task.attempt = 2;
    now = 1750;
    task.status = 'downloading';
    task.measure(2000, 4000, 2);
    assert.equal(view().packRate.meter, 'starting');
    assert.equal(view().speed, 0);
    task.measure(2500, 4000, 2);
    assert.equal(view().packRate.speed, 0);
    return { size: 4000 };
  });
});

test('pack speed spans short files, excludes resumed offsets, and restarts on retry, pause or shared limit changes', async t => {
  const { task, view, center } = await setup(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  task.beginPack([{ size: 500 }, { size: 10000 }, { size: 4500 }]);
  await task.run(500, null, async () => {
    task.measure(500, 500);
    assert.equal(view().packRate.meter, 'starting');
    return { size: 500 };
  });
  task.verifyPackFile(500);
  assert.equal(view().packRate, undefined);
  await task.run(10000, null, async () => {
    now = 400;
    task.resumedBytes = 9500;
    task.measure(9500, 10000);
    now = 1000;
    task.measure(10000, 10000);
    assert.equal(view().speed, 0);
    assert.deepEqual(view().packRate, { speed: 500, eta: null, meter: 'active' });
    return { size: 10000 };
  });
  task.verifyPackFile(10000);
  await task.run(4500, null, async () => {
    now = 2000;
    task.measure(500, 4500);
    assert.deepEqual(view().packRate, { speed: 500, eta: 8, meter: 'active' });
    assert.equal(view().speed, 0);
    now = 5600;
    assert.deepEqual(view().packRate, { speed: 0, eta: null, meter: 'stalled' });
    task.measure(800, 4500);
    now += 600;
    task.measure(1100, 4500);
    assert.equal(view().packRate.speed, 500);
    task.measure(1000, 4500, 2);
    assert.equal(view().packRate.meter, 'starting');
    now += 600;
    task.measure(1850, 4500, 2);
    now += 600;
    task.measure(2450, 4500, 2);
    assert.equal(view().packRate.speed, 1000);
    await center.configure({ limitKiBps: 1024 }, () => true);
    assert.equal(view().packRate.meter, 'starting');
    task.control('pause');
    assert.equal(view().packRate, undefined);
    task.control('resume');
    return { size: 4500 };
  });
  task.verifyPackFile(4500);
  assert.equal(view().packRate, undefined);
});

test('unknown total size still measures pack throughput without inventing time remaining', async t => {
  const { task, view } = await setup(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  task.beginPack([{ size: 300 }, { size: null }]);
  await task.run(300, null, async () => {
    for (const bytes of [100, 200, 300]) {
      now += 1000;
      task.measure(bytes, 300);
    }
    assert.deepEqual(view().packRate, { speed: 100, eta: null, meter: 'active' });
    return { size: 300 };
  });
});

test('selected downloads only: no archive bytes, duplicate final file, private metadata or extra progress events', async t => {
  const f = await setup(t);
  // A marketplace import uses the same operation for the outer archive.
  await downloadWithRetries('https://cdn.modrinth.com/archive', {
    signal: f.task.signal, dest: join(f.dataDir, 'outer.mrpack'), size: 420,
    allowedHosts: ['cdn.modrinth.com'], resolver,
    requestImpl: async () => ({ status: 200, headers: {}, stream: [Buffer.alloc(420)] }),
  });
  assert.equal(f.center.list()[0].receivedBytes, 420);
  assert.equal(Object.hasOwn(f.view(), 'pack'), false);
  const result = await f.run();
  assert.deepEqual(f.requests.map(r => r.size), [3, 7]);
  assert.deepEqual(f.progress.map(p => [p.done, p.total, p.bytes]), [[0, 2, 0], [0, 2, 3], [1, 2, 0],
    [1, 2, 0], [1, 2, 7], [2, 2, 0]]);
  assert.deepEqual(f.samples[0].pack, pack(0, 0, 0));
  assert.deepEqual(f.samples.filter(row => row.state === 'verifying').map(row => row.pack),
    [pack(0, 0, 3), pack(1, 3, 10)]);
  const boundaries = f.samples.filter(row => row.state === 'processing' && row.files?.completed === 1);
  assert.deepEqual(boundaries.map(row => row.pack), [pack(1, 3, 3), pack(1, 3, 3)]);
  const last = f.samples.at(-2);
  assert.deepEqual(last.files, { completed: 2, total: 2 });
  assert.deepEqual(last.pack, pack(2, 10, 10));
  assert.equal(last.bytes, 7);
  assert.equal(last.total, 7);
  assert.equal(f.view().files, null);
  assert.deepEqual(f.view().pack, pack(2, 10, 10));
  f.op.state = 'succeeded';
  f.center.finish(f.op);
  const [finished] = f.center.list();
  assert.deepEqual(finished.pack, pack(2, 10, 10));
  assert.equal(finished.receivedBytes, 430);
  finished.pack.verifiedBytes = 0;
  assert.deepEqual(f.center.list()[0].pack, pack(2, 10, 10));
  assert.doesNotMatch(JSON.stringify(f.samples), /private|https|\.jar|\.mrpack/);
  assert.doesNotMatch(JSON.stringify(f.progress), /pack|receivedBytes|verifiedBytes/);
  assert.doesNotMatch(await readFile(join(result.instanceDir, '.mc-import.json'), 'utf8'), /receivedBytes|verifiedBytes/);
  const next = new TransferCenter(f.dataDir);
  await next.initialize();
  assert.deepEqual(next.list(), []);
});

test('the pack follows transfer ACLs, including private marketplace ownership and scoped sessions', async t => {
  const f = await setup(t);
  await f.run();
  f.op.progress = { phase: 'overrides' };
  const { server } = createApp({
    config: { dataDir: f.dataDir, limits: { authFailuresPerMinute: 10 } },
    bus: new EventBus(),
    tokenStore: {
      verify(header) {
        const sessionId = header.slice(7);
        return { sessionId, instanceIds: sessionId === 'limited' ? ['one'] : null,
          scopes: sessionId === 'reader' ? ['read'] : ['read', 'operate', 'admin'] };
      },
      hasScope: (session, scope) => session.scopes.includes(scope),
    },
    services: {
      operations: { transfers: f.center },
      marketplaceAttempts: { assertOperationAccess(session) {
        if (session.sessionId === 'other') throw ERRORS.OPERATION_NOT_FOUND();
      } },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const role of ['owner', 'other', 'limited', 'reader']) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/transfers',
      { headers: { authorization: 'Bearer ' + role } });
    assert.equal(res.status, 200);
    const { items } = await res.json();
    if (role === 'owner') {
      assert.deepEqual(items[0].pack, pack(2, 10, 10));
      assert.equal(items[0].receivedBytes, 10);
      assert.ok(Number.isSafeInteger(items[0].elapsedMs));
      assert.equal(items[0].files, null);
      assert.doesNotMatch(JSON.stringify(items), /private|https|\.jar|\.mrpack/);
    } else assert.deepEqual(items, []);
  }
});

test('unknown selected size remains unknown after verification; one selected download retains the legacy shape', async t => {
  const multi = await setup(t, { missingSize: true });
  await multi.run();
  assert.ok(multi.samples.every(row => row.pack.totalBytes === null));
  assert.deepEqual(multi.view().pack, pack(2, 10, 10, null));
  const single = await setup(t, { optional: false });
  await single.run();
  assert.equal(single.requests.length, 1);
  assert.ok(single.samples.every(row => !Object.hasOwn(row, 'pack')));
  assert.deepEqual(single.samples.at(-2).files, { completed: 1, total: 1 });
});

test('a retry resumes or discards its prefix without billing it twice', async t => {
  for (const resume of [true, false]) {
    const f = await setup(t);
    await f.run((body, n) => {
      if (n === 2) return { status: 200, headers: {}, stream: (async function* () {
        yield body.subarray(0, 4);
        throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' });
      })() };
      if (n === 3 && resume) return { status: 206, headers: { 'content-range': 'bytes 4-6/7' }, stream: [body.subarray(4)] };
      return { status: 200, headers: {}, stream: [body.subarray(0, 1), body.subarray(1)] };
    });
    assert.deepEqual(f.requests.map(r => r.range), [undefined, undefined, 'bytes=4-']);
    const retry = f.samples.filter(row => row.attempt === 2 && row.state === 'downloading');
    assert.equal(retry[0].pack.receivedBytes, 7);
    assert.equal(retry.some(row => row.pack.receivedBytes === 4), !resume);
    assert.equal(f.center.list()[0].receivedBytes, resume ? 10 : 14);
    assert.ok(f.samples.every(row => row.pack.receivedBytes <= 10));
    assert.deepEqual(f.view().pack, pack(2, 10, 10));
  }
});

test('a failed checksum retracts the current bytes without touching the verified prefix', async t => {
  const f = await setup(t);
  await assert.rejects(f.run((body, n) => ({ status: 200, headers: {}, stream: [n === 2 ? Buffer.alloc(7) : body] })),
    { code: 'HASH_MISMATCH' });
  assert.deepEqual(f.samples.at(-1).pack, pack(1, 3, 10));
  assert.deepEqual(f.view().pack, pack(1, 3, 3));
  f.op.state = 'failed';
  f.center.finish(f.op);
  assert.equal(f.center.list()[0].receivedBytes, 10);
  assert.deepEqual(f.center.list()[0].pack, pack(1, 3, 3));
  assert.deepEqual(await readdir(join(f.dataDir, 'instances', '.staging')), []);
});

test('range pause, resume and cancellation use the task offset once and never mix neighboring operations', async t => {
  const f = await fixture(t, { delay: 5 });
  const file = f.task(f.center, 'import.commit', null);
  const other = f.task(f.center, 'core.install');
  const task = transferFor(file.options.signal);
  const peer = transferFor(other.options.signal);
  const sizes = [{ size: 3 }, { size: f.size }];
  peer.beginPack(sizes);
  assert.equal(Object.hasOwn(peer.view(), 'pack'), false);
  task.beginPack(sizes);
  await task.run(3, null, async () => ({ size: 3 }));
  task.verifyPackFile(3);
  const pending = assert.rejects(file.start(), { code: 'CANCELED' });
  try {
    await waitFor(() => file.view().bytes > 65536);
    file.control('pause');
    await waitFor(() => task.waiters.size > 0);
    const paused = file.view();
    assert.equal(paused.state, 'paused');
    assert.deepEqual(paused.pack, pack(1, 3, 3 + paused.bytes, f.size + 3));
    file.control('resume');
    await waitFor(() => file.view().resumedBytes > 0 && file.view().bytes > paused.bytes);
    const resumed = file.view();
    assert.deepEqual(resumed.pack, pack(1, 3, 3 + resumed.bytes, f.size + 3));
    assert.equal(Object.hasOwn(peer.view(), 'pack'), false);
  } finally {
    file.op.controller.abort();
    await pending;
  }
  assert.deepEqual(file.view().pack, pack(1, 3, 3, f.size + 3));
});
