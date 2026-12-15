import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, symlink, writeFile, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../../backend/db/database.js';
import { EventBus } from '../../../backend/server/events.js';
import { OperationService } from '../../../backend/runtime/operations.js';
import { JavaProvisioner } from '../../../backend/runtime/java-provisioner.js';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { downloadWithRetries } from '../../../backend/sources/verified-transfer.mjs';
import { rangeKey } from '../../../backend/sources/range-transfer.mjs';
import { runOperation, capacity } from '../../../backend/sources/operations.mjs';
import { downloadArtifact } from '../../../backend/sources/download.mjs';
import { fixture, waitFor, MiB, data, url, resolver, digest } from '../transfer-fixture.mjs';

test('loopback performance comparison: per-connection pacing; one complete object, disjoint lanes, bounded progress writes', async t => {
  for (const lanes of [1, 2, 4]) {
    const f = await fixture(t, { size: data.length, delay: 2 });
    await f.center.configure({ parallelism: lanes });
    const file = f.task(f.center, 'runtime.library.install', null);
    const start = performance.now();
    let reports = 0;
    const result = await file.start({ onProgress: () => reports++ });
    const elapsedMs = Math.round(performance.now() - start);
    t.diagnostic(JSON.stringify({ lanes, elapsedMs, sent: f.sent(), reports, peak: f.peak() }));
    assert.equal(f.requests.length, lanes);
    assert.equal(f.peak(), lanes);
    assert.equal(f.sent(), f.size);
    assert.equal(file.view().receivedBytes, f.sent());
    assert.equal(result.hashes.sha256, f.sha256);
    assert.equal(digest(await readFile(file.dest)), f.sha256);
    assert.ok(reports < 20);
    assert.deepEqual(await f.leftovers(), []);
    for (const request of f.requests.slice(1)) assert.equal(request.guard, '"release1"');
  }
});

test('large official core uses the actual artifact pipeline, recovers a cut without replaying the prefix', async t => {
  const f = await fixture(t, { policy: n => n === 0 ? { cut: MiB } : {}, delay: 1 });
  const { signal, requestImpl } = f.task().options;
  const artifact = { source: 'mojang', size: f.size, url, hashes: { sha256: f.sha256 } };
  const result = await downloadArtifact({ artifact, cacheRoot: join(f.root, 'cache'), downloadsRoot: join(f.root, 'downloads'),
    requestImpl, signal, resolver, retryDelayMs: 1 });
  assert.equal(result.sha256, f.sha256);
  assert.ok(f.requests.some(r => r.start > 0 && r.start <= MiB && r.guard === '"release1"'));
  assert.equal(f.center.list()[0].receivedBytes, f.size);
  assert.deepEqual(await f.leftovers(), []);
});

test('ignoring the probe reuses HTTP 200 exactly once; small files, missing size or explicit retries never probe', async t => {
  for (const opts of [{}, { size: 4567 }, { unknown: true }, { retries: 0 }]) {
    const f = await fixture(t, { ...opts, policy: () => ({ full: true }) });
    const file = f.task();
    await file.start({ ...(opts.unknown && { size: undefined }), retries: opts.retries });
    assert.equal(f.requests.length, 1);
    assert.equal(Boolean(f.requests[0].range), Object.keys(opts).length === 0);
    assert.equal(file.view().receivedBytes, f.size);
    assert.equal(digest(await readFile(file.dest)), f.sha256);
  }
});

test('range rejected, malformed interval or validator change resets safely to a single clean GET', async t => {
  for (const policy of [
    n => n === 0 ? { status: 416 } : {},
    n => n === 0 ? { invalid: true } : {},
    n => n === 1 ? { tag: '"release2"' } : {},
    n => n === 1 ? { full: true } : {},
  ]) {
    const f = await fixture(t, { policy });
    const file = f.task();
    await file.start();
    assert.equal(f.requests.at(-1).range, undefined);
    assert.equal(file.view().fallback, 'range');
    assert.equal(digest(await readFile(file.dest)), f.sha256);
  }
});

test('a range retry answered with a full body counts the discarded prefix and the replacement once', async t => {
  const f = await fixture(t, { policy: n => n === 0 ? { cut: MiB } : { full: true } });
  await f.center.configure({ parallelism: 1 });
  const file = f.task();
  await file.start();
  assert.equal(f.requests.length, 2);
  const prefix = Number(/^bytes=(\d+)-/.exec(f.requests[1].range)[1]);
  assert.ok(prefix > 0 && prefix <= MiB);
  assert.equal(file.view().fallback, 'range');
  assert.equal(file.view().bytes, f.size);
  assert.equal(file.view().receivedBytes, f.size + prefix);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
});

test('429 backs off to one connection; excessive waits and stalled servers have finite budgets', async t => {
  const f = await fixture(t, { policy: n => n === 0 ? { status: 429 } : {} });
  const file = f.task();
  await file.start();
  assert.equal(file.view().fallback, 'limit');
  assert.equal(f.peak(), 1);
  for (const [policy, code, count] of [[{ status: 429, after: '3600' }, 'HTTP_ERROR', 1],
    [{ status: 503 }, 'HTTP_ERROR', 3], [{ stall: true }, 'TIMEOUT', 5]]) {
    const g = await fixture(t, { policy: () => policy });
    const transfer = g.task();
    await assert.rejects(transfer.start({ idleTimeoutMs: 50 }), { code });
    assert.ok(g.requests.length <= count);
    assert.deepEqual(await g.leftovers(), []);
  }
});

test('bad bytes fail once without overwriting a destination, retaining a checkpoint or disclosing the URL', async t => {
  const f = await fixture(t, { policy: () => ({ corrupt: true }) });
  const file = f.task();
  await writeFile(file.dest, 'original');
  await assert.rejects(file.start(), e => e.code === 'HASH_MISMATCH' && !String(e).includes('private'));
  assert.equal(f.requests.length, 2);
  assert.equal(file.view().receivedBytes, f.size);
  assert.equal(await readFile(file.dest, 'utf8'), 'original');
  assert.deepEqual(await f.leftovers(), []);
});

test('pause releases a slot, original operation resumes, cancelling a paused or queued operation cleans up', async t => {
  const f = await fixture(t, { delay: 3 });
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(id => f.task(f.center, 'components.install', id));
  const first = a.start();
  const second = assert.rejects(b.start(), { code: 'CANCELED' });
  await waitFor(() => a.view().bytes >= 65536 && b.view().bytes >= 65536);
  const third = c.start();
  const fourth = assert.rejects(d.start(), { code: 'CANCELED' });
  await waitFor(() => d.view().state === 'queued' && c.view().state === 'queued');
  d.op.controller.abort();
  a.control('pause');
  await waitFor(() => c.view().bytes > 0);
  assert.equal(a.view().state, 'paused');
  assert.throws(() => a.control('pause'));
  b.control('pause');
  b.op.controller.abort();
  a.control('resume');
  const [result] = await Promise.all([first, second, third, fourth]);
  assert.ok(result.resumedFrom > 0);
  assert.deepEqual(await f.leftovers(), []);
  assert.equal(digest(await readFile(a.dest)), f.sha256);
});

test('a restarted daemon reuses only a matching, private checkpoint after a new operation is authorized', async t => {
  const f = await fixture(t, { delay: 2 });
  await f.center.configure({ parallelism: 1 });
  const a = f.task();
  const interrupted = assert.rejects(a.start(), { code: 'CANCELED' });
  await waitFor(() => a.view().bytes > 65536);
  f.center.closing = true;
  a.op.controller.abort();
  await interrupted;
  const names = await f.leftovers();
  assert.equal(names.length, 2);
  const metadata = join(f.center.store.root, names.find(n => n.endsWith('.json')));
  assert.equal((await stat(metadata)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(metadata, 'utf8'), /private|mojang|https|op-/);
  const next = new TransferCenter(f.root);
  await next.initialize();
  assert.equal(next.parallelism, 1);
  assert.equal(next.list().length, 0);
  const other = f.task(next, 'core.install', 'B');
  assert.equal((await other.start()).resumedFrom, 0);
  const b = f.task(next);
  const result = await b.start();
  assert.ok(result.resumedFrom >= 65536);
  assert.equal(f.requests.at(-1).start, result.resumedFrom);
  assert.equal(f.requests.at(-1).guard, '"release1"');
  assert.equal(other.view().receivedBytes, f.size);
  assert.equal(b.view().receivedBytes, f.size - result.resumedFrom);
  assert.equal(digest(await readFile(b.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('unsafe paths and tampered metadata never authorize a partial file; expired pairs are swept', async t => {
  const f = await fixture(t);
  const a = f.task();
  const key = rangeKey(url, a.options, ['core.install', 'A']);
  const path = join(f.center.store.root, key);
  const target = join(f.root, 'do-not-touch');
  await writeFile(target, 'untouched');
  await symlink(target, path + '.part');
  await assert.rejects(a.start());
  assert.equal(await readFile(target, 'utf8'), 'untouched');
  assert.equal(f.requests.length, 0);
  await writeFile(path + '.part', 'short', { mode: 0o600 });
  await writeFile(path + '.json', '{"size":1,"parts":[{"next":-1}]}', { mode: 0o600 });
  await f.task().start();
  assert.equal(f.requests[0].start, 0);
  for (const suffix of ['.part', '.json']) {
    await writeFile(path + suffix, 'stale', { mode: 0o600 });
    await utimes(path + suffix, 1, 1);
  }
  await f.center.store.sweep();
  assert.deepEqual(await f.leftovers(), []);
});

test('parking a transfer admits the next source worker, rejoining preserves the original operation and FIFO bound', async t => {
  const f = await fixture(t, { delay: 4 });
  const files = new Map();
  const services = { operations: {
    create({ kind, instanceId }) {
      const file = f.task(f.center, kind, instanceId);
      files.set(instanceId, file);
      return file.op;
    },
    start(op, run) {
      op.done = run({ signal: op.controller.signal });
    },
  } };
  const runs = ['first', 'second', 'third'].map(instanceId => runOperation({
    services, instanceId, kind: 'core.install', run: () => files.get(instanceId).start(),
  }));
  const [a, b, c] = files.values();
  await waitFor(() => a.view().bytes > 0 && b.view().bytes > 0);
  assert.equal(capacity().queued, 1);
  a.control('pause');
  await waitFor(() => c.view().bytes > 0);
  assert.equal(capacity().active, 2);
  a.control('resume');
  await waitFor(() => capacity().queued === 1);
  const result = await Promise.all(runs.map(op => op.done));
  assert.ok(result[0].resumedFrom > 0);
  assert.equal(files.size, 3);
  assert.equal(capacity().active, 0);
  assert.equal(capacity().queued, 0);
});

test('small files honor a long Retry-After without repeatedly requesting the same object', async t => {
  const f = await fixture(t, { size: 1024, policy: () => ({ status: 429, after: '120' }) });
  await assert.rejects(f.task().start(), { code: 'HTTP_ERROR' });
  assert.equal(f.requests.length, 1);
});

test('a small paused file restarts only that GET, updates file counts separately and never repeats the operation', async t => {
  const f = await fixture(t, { size: 2 * MiB, delay: 3 });
  const file = f.task(f.center, 'import.commit', null);
  file.op.progress = { phase: 'download', done: 3, total: 7 };
  const running = file.start();
  await waitFor(() => file.view().bytes > 0);
  file.control('pause');
  const previous = file.view().receivedBytes;
  assert.ok(previous > 0 && previous < f.size);
  assert.equal(file.view().resumable, false);
  assert.equal(file.view().total, f.size);
  assert.deepEqual(file.view().files, { completed: 3, total: 7 });
  file.control('resume');
  await running;
  assert.deepEqual(f.requests.map(r => r.start), [0, 0]);
  assert.equal(file.view().receivedBytes, previous + f.size);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
});

test('a faster worker takes another bounded interval while the first one is still slow', async t => {
  const f = await fixture(t, { size: 36 * MiB, policy: n => n === 0 ? { delay: 2 } : {} });
  const result = await f.task().start();
  assert.equal(result.hashes.sha256, f.sha256);
  assert.equal(f.sent(), f.size);
  assert.equal(f.peak(), 2);
  assert.equal(f.requests.length, 4);
  assert.ok(f.requests[2].active > 0);
  assert.equal(f.requests[2].start, 18 * MiB);
  assert.equal(f.requests[3].end, f.size);
});

test('live lanes: 2 → 4 → 1 fills pending ranges, then drains excess sockets without reassigning a byte', async t => {
  // Six intervals. Hold only the first grant on each of the four real HTTP
  // sockets, so the ordering assertions don't depend on machine throughput.
  const f = await fixture(t, { size: 66 * MiB + 7 });
  const file = f.task();
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
  const take = f.center.bandwidth.take.bind(f.center.bandwidth);
  let grants = 0;
  t.mock.method(f.center.bandwidth, 'take', async (...args) => {
    const gate = gates[grants++];
    if (gate) await gate.promise;
    return take(...args);
  });
  const done = file.start();
  try {
    await waitFor(() => grants === 2);
    assert.deepEqual(file.view().liveParallelism, { target: 2, pending: 4 });
    const revoked = () => { throw Error('revoked'); };
    await assert.rejects(f.center.configure({ parallelism: 4 }, revoked), /revoked/);
    assert.equal(file.view().connections, 2);
    assert.deepEqual(file.view().liveParallelism, { target: 2, pending: 4 });
    await f.center.configure({ parallelism: 4 });
    await waitFor(() => grants === 4);
    assert.deepEqual(file.view().liveParallelism, { target: 4, pending: 2 });
    assert.equal(f.peak(), 4);
    for (const parallelism of [1, 2, 4, 1]) {
      await f.center.configure({ parallelism });
      assert.deepEqual(file.view().liveParallelism, { target: parallelism, pending: 2 });
      assert.equal(file.view().connections, 4);
    }
    for (let i = 0; i < 3; i++) {
      gates[i].resolve();
      await waitFor(() => file.view().connections === 3 - i);
      assert.deepEqual(file.view().liveParallelism, { target: 1, pending: 2 });
      assert.equal(f.requests.length, 4);
    }
  } finally {
    for (const gate of gates) gate.resolve();
    await done;
  }
  assert.equal(f.requests.length, 6);
  assert.deepEqual(f.requests.slice(4).map(r => r.active), [0, 0]);
  assert.ok(f.requests.slice(1).every(r => r.guard === '"release1"'));
  let next = 0;
  for (const request of [...f.requests].sort((a, b) => a.start - b.start)) {
    assert.equal(request.start, next);
    next = request.end;
  }
  assert.equal(next, f.size);
  assert.equal(f.sent(), f.size);
  assert.equal(file.view().receivedBytes, f.size);
  assert.equal(file.view().liveParallelism, undefined);
  assert.equal(digest(await readFile(file.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('live lanes: wait for a valid 206, honor changes during pause and refill only remaining holes', async t => {
  const f = await fixture(t, { size: 36 * MiB });
  const file = f.task();
  const probe = Promise.withResolvers();
  let requests = 0;
  const done = file.start({ requestImpl: async (...args) => {
    if (++requests === 1) await probe.promise;
    return f.requestImpl(...args);
  } });
  try {
    await waitFor(() => requests === 1);
    await f.center.configure({ parallelism: 4, limitKiBps: 128 });
    assert.equal(requests, 1);
    assert.equal(file.view().liveParallelism, undefined);
    probe.resolve();
    await waitFor(() => file.view().segments?.length === 4 && file.view().segments.every(p => p.bytes > 0));
    assert.deepEqual(file.view().liveParallelism, { target: 4, pending: 0 });
    assert.equal(file.view().connections, 4);
    file.control('pause');
    await waitFor(() => file.view().pauseCheckpoint?.state === 'saved');
    const saved = file.view().pauseCheckpoint.bytes;
    await f.center.configure({ parallelism: 1 });
    assert.equal(file.view().liveParallelism, undefined);
    assert.equal(requests, 4);
    file.control('resume');
    await waitFor(() => file.view().liveParallelism?.target === 1);
    assert.equal(file.view().resumedBytes, saved);
    assert.equal(file.view().connections, 1);
    await f.center.configure({ parallelism: 4 });
    await waitFor(() => f.requests.length === 8);
    assert.equal(file.view().connections, 4);
    assert.ok(f.requests.slice(4).every(r => r.guard === '"release1"'));
    const resumed = f.requests.slice(4).sort((a, b) => a.start - b.start);
    assert.equal(resumed.reduce((sum, r, i) => sum + r.start - i * 9 * MiB, 0), saved);
    await f.center.configure({ limitKiBps: 0 });
    assert.equal((await done).hashes.sha256, f.sha256);
    assert.equal(requests, 8);
    assert.deepEqual(await f.leftovers(), []);
  } finally {
    probe.resolve();
    file.op.controller.abort();
    await done.catch(() => {});
  }
});

test('live lanes: a full GET, a refused range and an occupied final wave never spawn speculative requests', async t => {
  for (const mode of ['serial', 'ignored', 'last wave']) await t.test(mode, async t => {
    const f = await fixture(t, { policy: () => ({ full: mode === 'ignored' }) });
    await f.center.configure({ parallelism: mode === 'serial' ? 1 : 2, limitKiBps: 128 });
    const file = f.task();
    const done = file.start();
    const expected = mode === 'last wave' ? 2 : 1;
    try {
      await waitFor(() => file.view().bytes > 0 && f.requests.length === expected);
      await f.center.configure({ parallelism: 4 });
      const row = file.view();
      assert.equal(row.connections, expected);
      assert.deepEqual(row.liveParallelism, mode === 'last wave' ? { target: 4, pending: 0 } : undefined);
      await f.center.configure({ limitKiBps: 0 });
      assert.equal((await done).hashes.sha256, f.sha256);
      assert.equal(f.requests.length, expected);
      assert.equal(f.sent(), f.size);
    } finally {
      file.op.controller.abort();
      await done.catch(() => {});
    }
  });
});

test('live lanes: a refusal on a new lane or repeated network errors pin the file to serial', async t => {
  for (const [reason, refusal] of [['limit', { status: 429 }], ['limit', { status: 503 }],
    ['range', { tag: '"other"' }], ['network', { status: 500 }]]) {
    await t.test(reason + ' ' + (refusal.status ?? 'validator'), async t => {
      const f = await fixture(t, { size: 36 * MiB,
        policy: i => (reason === 'network' ? i < 2 : i === 2) ? refusal : {} });
      await f.center.configure({ limitKiBps: 128 });
      const file = f.task();
      const done = file.start();
      try {
        if (reason !== 'network') {
          await waitFor(() => file.view().segments?.filter(p => p.bytes > 0).length === 2);
          await f.center.configure({ parallelism: 4 });
        }
        // A refusal sets the fallback reason while the previous round's
        // offsets can still be visible. Wait for actual replacement bytes.
        const attempts = reason === 'network' ? 3 : 2;
        await waitFor(() => {
          const row = file.view();
          return row.fallback === reason && row.attempt === attempts && row.state === 'downloading'
            && row.connections === 1 && row.bytes > row.resumedBytes;
        });
        const start = f.requests.length - 1;
        for (const parallelism of [1, 4]) {
          await f.center.configure({ parallelism });
          assert.equal(file.view().connections, 1);
          assert.equal(file.view().liveParallelism, undefined);
        }
        await f.center.configure({ limitKiBps: 0 });
        const result = await done;
        assert.equal(result.hashes.sha256, f.sha256);
        assert.equal(result.attempts, attempts);
        assert.ok(f.requests.slice(start + 1).every(r => r.active === 0));
        if (reason === 'range') assert.equal(f.requests[start].range, undefined);
        if (reason === 'limit') assert.ok(f.requests[start].start > 0);
        assert.deepEqual(await f.leftovers(), []);
      } finally {
        file.op.controller.abort();
        await done.catch(() => {});
      }
    });
  }
});

test('live lanes: corrupt bytes from an added worker are never published', async t => {
  const f = await fixture(t, { size: 36 * MiB, policy: i => ({ corrupt: i === 3 }) });
  await f.center.configure({ limitKiBps: 128 });
  const file = f.task();
  const failed = assert.rejects(file.start(), { code: 'HASH_MISMATCH' });
  try {
    await waitFor(() => file.view().bytes > 0);
    await f.center.configure({ parallelism: 4 });
    await waitFor(() => f.requests.length === 4);
    await f.center.configure({ limitKiBps: 0 });
    await failed;
    await assert.rejects(stat(file.dest), { code: 'ENOENT' });
    assert.equal(f.requests.length, 4);
    assert.deepEqual(await f.leftovers(), []);
  } finally {
    file.op.controller.abort();
    await failed;
  }
});

test('Temurin archive staging uses ranges, revalidates the redirect on every request and never executes the fixture', async t => {
  const f = await fixture(t);
  const a = f.task(f.center, 'runtime.library.install', null);
  const redirects = [];
  const service = new JavaProvisioner({
    platform: 'darwin', architecture: 'arm64', javaInstaller: { root: join(f.root, 'runtimes') },
    transport: { resolver, requestImpl: (source, context) => {
      if (source.startsWith('https://github.com/')) {
        redirects.push(context.headers.range);
        return { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/fake?ticket=fixture' } };
      }
      return a.options.requestImpl(source, context);
    } },
  });
  const updates = [];
  const archive = await service.downloadAsset({ url: 'https://github.com/adoptium/fixture', version: '25.0.2+10',
    size: f.size, sha256: f.sha256, fileName: 'fixture.tar.gz' }, a.options.signal, p => updates.push(p));
  assert.equal(redirects.length, 2);
  assert.deepEqual(redirects, f.requests.map(r => r.range));
  assert.equal((await stat(archive.archivePath)).mode & 0o777, 0o600);
  assert.equal(digest(await readFile(archive.archivePath)), f.sha256);
  assert.equal(updates.at(-1).bytes, f.size);
  assert.equal(a.view().receivedBytes, f.size);
  assert.doesNotMatch(JSON.stringify(updates), /receivedBytes|elapsedMs/);
  assert.doesNotMatch(JSON.stringify(f.center.list()), /ticket|github|https/);
  assert.deepEqual(await f.leftovers(), []);
});

test('a redirect outside the source whitelist aborts before any connection or publication', async t => {
  const f = await fixture(t);
  const a = f.task();
  let calls = 0;
  await assert.rejects(a.start({ requestImpl: async () => {
    calls++;
    return { status: 302, headers: { location: 'https://invalid.example/forbidden?ticket=test' } };
  } }), error => error.code === 'REDIRECT_BLOCKED' && !error.message.includes('ticket'));
  assert.equal(calls, 1);
  assert.deepEqual(await f.leftovers(), []);
});

test('real operation shutdown preserves a paused download; reauthorization publishes once and the commit cannot be interrupted', async t => {
  const f = await fixture(t, { delay: 3 });
  const db = openDatabase(join(f.root, 'data', 'test.sqlite'), fileURLToPath(new URL('../../../backend/db/migrations/', import.meta.url)));
  t.after(() => db.close());
  const bus = new EventBus({ bufferSize: 100 });
  let published = 0;
  const start = (operations, center) => runOperation({
    services: { operations }, kind: 'core.library.download',
    run: async ({ signal, operationId, progress, beginCommit }) => {
      const result = await downloadWithRetries(url, {
        signal, adaptive: true, allowedHosts: ['piston-data.mojang.com'], resolver, requestImpl: f.requestImpl,
        hashes: { sha256: f.sha256 }, size: f.size, dest: join(f.root, operationId),
        onProgress: (bytes, total) => progress({ phase: 'download', done: bytes, bytes, total }),
      });
      assert.ok(result.resumedFrom > 0);
      beginCommit();
      assert.equal(center.list()[0].cancellable, false);
      assert.throws(() => operations.cancel(operationId), { code: 'OPERATION_COMMITTING' });
      assert.throws(() => center.control(operationId, 'pause'), { code: 'CONFLICT' });
      published++;
      return { sha256: result.hashes.sha256 };
    },
  });
  const service = new OperationService({ db, bus, transfers: f.center });
  const old = start(service, f.center);
  await waitFor(() => f.center.list()[0]?.bytes > 65536);
  f.center.control(old.id, 'pause');
  await waitFor(() => capacity().active === 0);
  service.beginShutdown();
  await old.done;
  assert.equal(old.state, 'cancelled');
  assert.ok(f.center.list()[0].receivedBytes >= 65536);
  assert.doesNotMatch(JSON.stringify(service.get(old.id)), /receivedBytes|elapsedMs/);
  assert.equal(published, 0);
  assert.equal((await f.leftovers()).length, 2);
  const next = new TransferCenter(f.root);
  await next.initialize();
  const restarted = new OperationService({ db, bus, transfers: next });
  assert.equal(next.list().length, 0);
  assert.equal(restarted.get(old.id).state, 'cancelled');
  const fresh = start(restarted, next);
  await fresh.done;
  assert.equal(fresh.state, 'succeeded', JSON.stringify(fresh.error));
  assert.equal(published, 1);
  assert.equal(next.list()[0].state, 'succeeded');
  assert.equal(next.list()[0].receivedBytes, f.size - next.list()[0].resumedBytes);
  assert.doesNotMatch(JSON.stringify(restarted.get(fresh.id)), /receivedBytes|elapsedMs/);
  assert.equal(digest(await readFile(join(f.root, fresh.id))), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});
