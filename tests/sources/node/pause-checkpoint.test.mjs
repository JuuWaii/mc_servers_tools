import test from 'node:test';
import assert from 'node:assert/strict';
import { open, readFile, stat, truncate, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { TransferCenter, transferFor } from '../../../backend/sources/transfer-center.mjs';
import { digest, fixture, MiB, waitFor } from '../transfer-fixture.mjs';

const prefix = 256 * 1024;
const parked = job => waitFor(() => transferFor(job.op.controller.signal).waiters.size > 0);
const hidden = row => assert.equal(Object.hasOwn(row, 'pauseCheckpoint'), false);

async function handleMethod(t, f, method, wrap) {
  const dir = await open(f.root, 'r');
  const proto = Object.getPrototypeOf(dir);
  await dir.close();
  const original = proto[method];
  t.mock.method(proto, method, function (...args) {
    return wrap(() => original.apply(this, args), ...args);
  });
}

test('pause freezes the UI before a sparse late write; only the published intervals survive restart', async t => {
  let stall = true;
  const f = await fixture(t, { policy: () => stall ? { stopAfter: prefix } : {} });
  const job = f.task();
  const releaseWrite = Promise.withResolvers(), publish = Promise.withResolvers();
  let pending = 0, synced = false, publishing = false;
  await handleMethod(t, f, 'write', async (write, buffer, offset, length, position) => {
    if (position === Math.floor(f.size / 2)) {
      pending = length;
      await releaseWrite.promise;
    }
    return write();
  });
  await handleMethod(t, f, 'datasync', async sync => {
    await sync();
    synced = true;
  });
  const save = f.center.store.write.bind(f.center.store);
  t.mock.method(f.center.store, 'write', async (...args) => {
    if (job.view().state === 'paused') {
      publishing = true;
      await publish.promise;
    }
    return save(...args);
  });
  const stopped = assert.rejects(job.start(), { code: 'CANCELED' });
  let bytes;
  try {
    await waitFor(() => pending && job.view().bytes === prefix);
    hidden(job.view());
    const paused = job.control('pause');
    assert.deepEqual(paused.pauseCheckpoint, { state: 'saving' });
    assert.deepEqual([...f.center.liveDownloads()], [{ state: 'paused' }]);
    releaseWrite.resolve();
    await waitFor(() => publishing);
    assert.equal(synced, true);
    assert.deepEqual(job.view().pauseCheckpoint, { state: 'saving' });
    publish.resolve();
    await parked(job);
    const saved = job.view();
    bytes = prefix + pending;
    assert.deepEqual(saved.pauseCheckpoint, { state: 'saved', bytes });
    assert.equal(saved.bytes, prefix);
    assert.deepEqual(saved.segments, paused.segments);
    assert.equal(saved.connections, 0);
    assert.equal(saved.speed, 0);
    assert.deepEqual(paused.pauseCheckpoint, { state: 'saving' });
    saved.pauseCheckpoint.bytes = -1;
    assert.equal(job.view().pauseCheckpoint.bytes, bytes);
    assert.deepEqual((await f.center.listPartials()).items, []);
    const part = (await f.leftovers()).find(name => name.endsWith('.part'));
    assert.ok((await stat(join(f.center.store.root, part))).size > bytes);
  } finally {
    releaseWrite.resolve();
    publish.resolve();
    f.center.closing = true;
    job.op.controller.abort();
    await stopped;
  }
  hidden(job.view());
  stall = false;
  const next = new TransferCenter(f.root);
  await next.initialize();
  assert.deepEqual((await next.listPartials()).items.map(item => item.bytes), [bytes]);
  const resumed = f.task(next);
  hidden(resumed.view());
  const sent = f.sent();
  assert.equal((await resumed.start()).resumedFrom, bytes);
  assert.equal(f.sent() - sent, f.size - bytes);
  assert.equal(digest(await readFile(resumed.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});

test('an aborted writer cannot acknowledge a newer pause or another file', async t => {
  const f = await fixture(t, { policy: () => ({ stopAfter: prefix }) });
  await f.center.configure({ parallelism: 1 });
  const job = f.task();
  const release = Promise.withResolvers();
  const save = f.center.store.write.bind(f.center.store);
  let blocked = false;
  t.mock.method(f.center.store, 'write', async (...args) => {
    if (job.view().state === 'paused') {
      blocked = true;
      await release.promise;
    }
    return save(...args);
  });
  const stopped = assert.rejects(job.start(), { code: 'CANCELED' });
  try {
    await waitFor(() => job.view().bytes === prefix);
    assert.equal(f.center.controlQueue(f.center.list(), 'pause', 'operator'), 1);
    await waitFor(() => blocked);
    assert.equal(f.center.controlQueue(f.center.list('operator'), 'resume', 'operator'), 1);
    hidden(job.view());
    hidden(job.control('pause'));
    release.resolve();
    await parked(job);
    hidden(job.view());
    hidden(job.control('resume'));
    await waitFor(() => job.view().bytes === 2 * prefix);
    assert.deepEqual(job.control('pause').pauseCheckpoint, { state: 'saving' });
    await parked(job);
    assert.deepEqual(job.view().pauseCheckpoint, { state: 'saved', bytes: 2 * prefix });
    hidden(f.task(f.center, 'core.install', 'B').view());
    const expired = Date.now() + 25 * 3600_000;
    const clock = t.mock.method(Date, 'now', () => expired);
    assert.deepEqual(job.view().pauseCheckpoint, { state: 'unavailable' });
    clock.mock.restore();
  } finally {
    release.resolve();
    job.op.controller.abort();
    hidden(job.view());
    await stopped;
  }
  assert.deepEqual(await f.leftovers(), []);
});

for (const fault of ['datasync', 'publish', 'missing', 'truncated']) {
  test('no receipt for a failed or unverifiable checkpoint: ' + fault, async t => {
    const f = await fixture(t, { policy: () => ({ stopAfter: prefix }) });
    await f.center.configure({ parallelism: 1 });
    const job = f.task();
    const fail = () => { throw Object.assign(new Error('private file data'), { code: 'EIO' }); };
    const save = f.center.store.write.bind(f.center.store);
    await handleMethod(t, f, 'datasync', sync =>
      fault === 'datasync' && job.view().state === 'paused' ? fail() : sync());
    t.mock.method(f.center.store, 'write', async (name, ...args) => {
      const pausing = job.view().state === 'paused';
      if (pausing && fault === 'publish') fail();
      await save(name, ...args);
      if (pausing && fault === 'missing') await unlink(join(f.center.store.root, name));
      if (pausing && fault === 'truncated') await truncate(join(f.center.store.root, name.replace('.json', '.part')));
    });
    const fatal = fault === 'datasync' || fault === 'publish';
    const stopped = assert.rejects(job.start(), { code: fatal ? 'EIO' : 'CANCELED' });
    try {
      await waitFor(() => job.view().bytes === prefix);
      assert.deepEqual(job.control('pause').pauseCheckpoint, { state: 'saving' });
      if (fatal) {
        await stopped;
        hidden(job.view());
      } else {
        await parked(job);
        assert.deepEqual(job.view().pauseCheckpoint, { state: 'unavailable' });
      }
    } finally {
      job.op.controller.abort();
      await stopped;
    }
    assert.deepEqual(await f.leftovers(), []);
  });
}

test('empty, ephemeral and Range-rejected files cannot claim resumable bytes', async t => {
  for (const mode of ['empty', 'small', 'fallback']) {
    const f = await fixture(t, { size: mode === 'small' ? MiB : undefined,
      policy: () => ({ stall: mode === 'empty', full: mode === 'fallback', stopAfter: prefix }) });
    const job = f.task();
    const stopped = assert.rejects(job.start(), { code: 'CANCELED' });
    try {
      await waitFor(() => mode === 'empty' ? f.requests.length === 2 : job.view().bytes === prefix);
      job.control('pause');
      await parked(job);
      if (mode === 'empty') assert.deepEqual(job.view().pauseCheckpoint, { state: 'unavailable' });
      else hidden(job.view());
    } finally {
      job.op.controller.abort();
      await stopped;
    }
    assert.deepEqual(await f.leftovers(), []);
  }
});

test('a queued file and a complete cursor cannot reuse a previous file receipt on the same task', async t => {
  const f = await fixture(t, { policy: i => i === 0 ? { stopAfter: prefix } : {} });
  await f.center.configure({ parallelism: 1 });
  const job = f.task();
  const first = job.start();
  try {
    await waitFor(() => job.view().bytes === prefix);
    job.control('pause');
    await parked(job);
    assert.deepEqual(job.view().pauseCheckpoint, { state: 'saved', bytes: prefix });
    hidden(job.control('resume'));
    assert.equal((await first).resumedFrom, prefix);
  } finally {
    if (job.view().state !== 'processing') job.op.controller.abort();
    await Promise.allSettled([first]);
  }
  hidden(job.view());
  const { signal } = job.op.controller;
  await f.center.acquire(signal);
  await f.center.acquire(signal);
  const second = job.start({ dest: join(f.root, 'second') });
  try {
    await waitFor(() => job.view().state === 'queued');
    hidden(job.control('pause'));
    await parked(job);
    hidden(job.view());
  } finally {
    f.center.release();
    f.center.release();
  }
  // A failed final sync may leave a synthetic last byte for re-verification.
  // It is not a receipt for a partially downloaded file.
  let paused = false;
  await handleMethod(t, f, 'write', (write, buffer, offset, n, position) => {
    if (!paused && position + n === f.size) {
      paused = true;
      job.control('pause');
    }
    return write();
  });
  try {
    hidden(job.control('resume'));
    await waitFor(() => paused);
    await parked(job);
    assert.deepEqual(job.view().pauseCheckpoint, { state: 'unavailable' });
    hidden(job.control('resume'));
    assert.equal((await second).hashes.sha256, f.sha256);
    hidden(job.view());
    assert.deepEqual(await f.leftovers(), []);
  } finally {
    job.op.controller.abort();
    await Promise.allSettled([second]);
  }
});
