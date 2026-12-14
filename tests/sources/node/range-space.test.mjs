import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { rangeKey } from '../../../backend/sources/range-transfer.mjs';
import { checkpointLibrary } from '../../../backend/sources/transfer-checkpoint.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { fixture, waitFor, MiB, data, url, digest } from '../transfer-fixture.mjs';

const fault = code => Object.assign(new Error('private /path/to/data?token=secret'), { code });
const rejectsSpace = (promise, code = 'ENOSPC') => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  assert.equal(error.message, '磁盘空间不足。');
  assert.equal(error.detail, undefined);
  assert.doesNotMatch(JSON.stringify(error), /private|secret|part|bavail|free|bytes/);
  return true;
});

function available(t, bytes) {
  const state = { bytes, paths: [] };
  t.mock.method(fs, 'statfs', async path => {
    state.paths.push(path);
    if (state.bytes === null) throw fault('ENOTSUP');
    return { bavail: BigInt(state.bytes), bfree: 1n << 35n, bsize: 1n };
  });
  return state;
}

// Only patch the fixture's temporary FileHandles. HTTP, positioned writes
// before the fault, metadata publication and the final hash remain real.
async function inject(t, f, method, shouldFail, code) {
  const handle = await fs.open(f.root, 'r');
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const native = proto[method];
  return t.mock.method(proto, method, async function (...args) {
    if (await shouldFail(this, args)) throw fault(code);
    return native.apply(this, args);
  });
}

async function seed(f, task, parts, selection) {
  const key = rangeKey(url, task.options, [task.op.kind, task.op.instanceId]);
  const slot = await f.center.store.reserve(key);
  try {
    const file = await fs.open(slot.path, 'wx', 0o600);
    try {
      for (const { start, next } of parts) {
        if (next > start) await file.write(data, start, next - start, start);
      }
      await file.datasync();
    } finally { await file.close(); }
    const library = checkpointLibrary(key, task.op, selection);
    await slot.checkpoint({ size: f.size, tag: '"release1"', parts, kind: task.op.kind, library });
    return { part: slot.path, json: join(f.center.store.root, key + '.json') };
  } finally { slot.release(); }
}

async function resume(f, prefix) {
  const next = new TransferCenter(f.root);
  await next.initialize();
  const [item] = (await next.listPartials()).items;
  assert.equal(item.bytes, prefix);
  const task = f.task(next);
  const sent = f.sent();
  const result = await task.start();
  assert.equal(result.resumedFrom, prefix);
  assert.equal(f.sent() - sent, f.size - prefix);
  assert.equal(f.requests.at(-1).guard, '"release1"');
  assert.equal(digest(await fs.readFile(task.dest)), f.sha256);
  assert.deepEqual(await f.leftovers(), []);
}

test('preflight uses the partial volume and available blocks before HTTP; unknown capacity does not block', async t => {
  const f = await fixture(t);
  const space = available(t, f.size - 1);
  const a = f.task();
  await fs.writeFile(a.dest, 'untouched');
  await rejectsSpace(a.start());
  assert.deepEqual(space.paths, [join(f.center.store.root, rangeKey(url, a.options, ['core.install', 'A']) + '.part')]);
  assert.equal(f.requests.length, 0);
  assert.equal(await fs.readFile(a.dest, 'utf8'), 'untouched');
  assert.deepEqual(await f.leftovers(), []);
  space.bytes = 0;
  assert.equal((await f.center.listPartials()).availableBytes, 0);
  space.bytes = -1;
  assert.equal((await f.center.listPartials()).availableBytes, undefined);
  space.bytes = 2 ** 54;
  assert.equal((await f.center.listPartials()).availableBytes, undefined);
  space.bytes = null;
  assert.equal((await f.center.listPartials()).availableBytes, undefined);
  assert.equal((await f.task().start()).hashes.sha256, f.sha256);
});

test('a sparse checkpoint needs only its holes, and refusal does not refresh or replace either file', async t => {
  const f = await fixture(t);
  const a = f.task();
  const parts = [{ start: 0, next: MiB, end: f.size - MiB }, { start: f.size - MiB, next: f.size, end: f.size }];
  const { part, json } = await seed(f, a, parts);
  assert.equal((await fs.stat(part)).size, f.size);
  const before = (await f.center.listPartials()).items;
  const metadata = await fs.readFile(json);
  const space = available(t, f.size - 2 * MiB - 1);
  await rejectsSpace(a.start());
  assert.equal(f.requests.length, 0);
  assert.deepEqual((await f.center.listPartials()).items, before);
  assert.deepEqual(await fs.readFile(json), metadata);
  space.bytes++;
  await resume(f, 2 * MiB);
});

test('two jobs cannot spend the same available space; cancellation releases the reservation', async t => {
  let stall = true;
  const f = await fixture(t, { policy: () => ({ stall }) });
  await f.center.configure({ parallelism: 1 });
  available(t, f.size * 2 - 1);
  const a = f.task(), b = f.task(f.center, 'core.install', 'B');
  const active = assert.rejects(a.start(), { code: 'CANCELED' });
  try {
    await waitFor(() => f.requests.length === 1);
    assert.equal((await f.center.listPartials()).availableBytes, f.size - 1);
    await rejectsSpace(b.start());
    assert.equal(f.requests.length, 1);
  } finally {
    a.op.controller.abort();
    await active;
  }
  assert.deepEqual(await f.leftovers(), []);
  stall = false;
  assert.equal((await f.center.listPartials()).availableBytes, f.size * 2 - 1);
  assert.equal((await f.task().start()).hashes.sha256, f.sha256);
});

test('bytes already written by another job are not charged twice', async t => {
  const f = await fixture(t, { policy: index => index === 0 ? { stopAfter: MiB } : {} });
  await f.center.configure({ parallelism: 1 });
  const space = available(t, f.size * 2);
  const a = f.task(), b = f.task(f.center, 'core.install', 'B');
  const active = assert.rejects(a.start(), { code: 'CANCELED' });
  try {
    await waitFor(() => a.view().bytes === MiB);
    space.bytes -= MiB;
    assert.equal((await f.center.listPartials()).availableBytes, f.size);
    assert.equal((await b.start()).hashes.sha256, f.sha256);
  } finally {
    a.op.controller.abort();
    await active;
  }
  assert.deepEqual(await f.leftovers(), []);
});

test('a failed positioned write retains the actual written prefix and resumes across restart', async t => {
  const f = await fixture(t);
  await f.center.configure({ parallelism: 1 });
  const fault = await inject(t, f, 'write', (_, args) => args[3] >= MiB, 'ENOSPC');
  const a = f.task();
  await rejectsSpace(a.start());
  fault.mock.restore();
  const prefix = a.view().bytes;
  assert.ok(prefix >= MiB && prefix < f.size);
  await resume(f, prefix);
});

for (const stage of ['datasync', 'sidecar']) {
  test('EDQUOT survives secondary ' + stage + ' failure, retaining the last durable checkpoint', async t => {
    const f = await fixture(t);
    await f.center.configure({ parallelism: 1 });
    const task = f.task();
    const { json } = await seed(f, task, [{ start: 0, next: MiB, end: f.size }]);
    const original = await fs.readFile(json);
    const write = await inject(t, f, 'write', (_, args) => args[3] >= 2 * MiB, 'EDQUOT');
    const secondary = stage === 'datasync' ? await inject(t, f, 'datasync', () => true, 'ENOSPC')
      : t.mock.method(f.center.store, 'write', async () => { throw fault('ENOSPC'); });
    await rejectsSpace(task.start(), 'EDQUOT');
    assert.ok(secondary.mock.callCount() > 0);
    secondary.mock.restore();
    write.mock.restore();
    assert.deepEqual(await fs.readFile(json), original);
    await resume(f, MiB);
  });
}

test('a full archive failing final sync becomes private again and requires a final guarded byte plus full verification', async t => {
  const f = await fixture(t);
  const full = await inject(t, f, 'sync', async file => (await file.stat()).size === f.size, 'ENOSPC');
  const a = f.task();
  await rejectsSpace(a.start());
  full.mock.restore();
  await assert.rejects(fs.stat(a.dest), { code: 'ENOENT' });
  const part = (await f.leftovers()).find(name => name.endsWith('.part'));
  assert.equal((await fs.stat(join(f.center.store.root, part))).mode & 0o777, 0o600);
  await resume(f, f.size - 1);
});

test('serial fallback cannot revive an old checkpoint after truncation and a second disk failure', async t => {
  const f = await fixture(t, { policy: () => ({ full: true, tag: '"release2"' }) });
  const a = f.task();
  await seed(f, a, [{ start: 0, next: MiB, end: f.size }]);
  await inject(t, f, 'write', (_, args) => args[3] >= 2 * MiB, 'ENOSPC');
  await inject(t, f, 'datasync', () => true, 'EDQUOT');
  await rejectsSpace(a.start());
  assert.deepEqual(await f.leftovers(), []);
});

test('a corrupt resumed file fails verification and discards the old checkpoint', async t => {
  const f = await fixture(t, { policy: () => ({ corrupt: true }) });
  const a = f.task();
  await seed(f, a, [{ start: 0, next: MiB, end: f.size }]);
  await assert.rejects(a.start(), { code: 'HASH_MISMATCH' });
  assert.deepEqual(await f.leftovers(), []);
});

test('explicit library admission with a full volume preserves the exact authorized pair for a new review', async t => {
  const f = await fixture(t);
  const a = f.task(f.center, 'core.library.download', null);
  const pick = { source: 'mojang', gameVersion: '1.21.4', build: '1.21.4' };
  await seed(f, a, [{ start: 0, next: MiB, end: f.size }], pick);
  const [item] = (await f.center.listPartials()).items;
  const space = available(t, 0);
  const { slot } = await f.center.store.libraryEntry(item.id, true);
  await rejectsSpace(a.start({ resumeSlot: slot, librarySelection: pick }));
  assert.equal(f.requests.length, 0);
  assert.deepEqual((await f.center.listPartials()).items, [item]);
  space.bytes = f.size - MiB;
  const next = await f.center.store.libraryEntry(item.id, true);
  const b = f.task(f.center, 'core.library.download', null);
  const result = await b.start({ resumeSlot: next.slot, librarySelection: pick });
  assert.equal(result.resumedFrom, MiB);
  assert.equal(f.sent(), f.size - MiB);
  assert.deepEqual(await f.leftovers(), []);
});

test('a sync failure while checkpointing a cut cannot displace the previous durable intervals', async t => {
  const f = await fixture(t, { policy: index => index === 0 ? { cut: 256 * 1024 } : {} });
  await f.center.configure({ parallelism: 1 });
  const task = f.task();
  const { json } = await seed(f, task, [{ start: 0, next: MiB, end: f.size }]);
  const original = await fs.readFile(json);
  const flush = await inject(t, f, 'datasync', () => true, 'EDQUOT');
  await rejectsSpace(task.start(), 'EDQUOT');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await fs.readFile(json), original);
  flush.mock.restore();
  await resume(f, MiB);
});

test('a replaced partial cannot inherit a checkpoint when the original writer runs out of space', async t => {
  const f = await fixture(t);
  await f.center.configure({ parallelism: 1 });
  const a = f.task();
  const { part } = await seed(f, a, [{ start: 0, next: MiB, end: f.size }]);
  await inject(t, f, 'write', async (_, args) => {
    if (args[3] < 2 * MiB) return false;
    await fs.rename(part, join(f.root, 'retired'));
    await fs.writeFile(part, Buffer.alloc(3 * MiB), { mode: 0o600 });
    return true;
  }, 'ENOSPC');
  await rejectsSpace(a.start());
  assert.deepEqual((await f.center.listPartials()).items, []);
  assert.deepEqual(await f.leftovers(), []);
});
