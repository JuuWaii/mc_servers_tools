import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, open, opendir, readFile, readdir, rename, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ERRORS } from '../../../backend/core/errors.js';
import { importMrpack } from '../../../backend/imports/import.mjs';
import { inspectMrpack } from '../../../backend/imports/mrpack.mjs';
import { clientArchive } from '../../../backend/runtime/client-pack/archive.js';
import { createApp } from '../../../backend/server/app.js';
import { EventBus } from '../../../backend/server/events.js';
import { downloadVerified } from '../../../backend/sources/http.mjs';
import { TransferCenter, transferFor } from '../../../backend/sources/transfer-center.mjs';
import { resolver, waitFor } from '../transfer-fixture.mjs';

const allow = () => true;
const hash = (body, algo = 'sha256') => createHash(algo).update(body).digest('hex');
const body = Buffer.alloc(193 * 1024 + 13, 42);
const second = Buffer.from('another module');
const cacheLimits = { limitFiles: 1024, limitBytes: 1024 ** 3, retentionHours: 168 };
const defaults = { ...cacheLimits, enabled: false, available: true, files: 0, bytes: 0 };
const status = center => center.packCacheStatus(allow);
const set = (center, on = true) => center.configurePackCache(on, allow);

function entry(name, data = body) {
  return { path: 'mods/secret-' + name + '.jar', fileSize: data.length,
    env: { client: 'optional', server: 'required' },
    hashes: { sha1: hash(data, 'sha1'), sha512: hash(data, 'sha512') },
    downloads: ['https://cdn.modrinth.com/data/abc/versions/1/' + name + '.jar'] };
}

async function createCenter(dir) {
  const center = new TransferCenter(dir);
  await center.initialize();
  return center;
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'bl-pack-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const center = await createCenter(root);
  const calls = [];
  const controls = {};
  let seq = 0;
  async function prepare(files = [entry('one')], owner = center) {
    const instanceId = 'private-instance-' + (++seq);
    const archive = join(root, instanceId + '.mrpack');
    await writeFile(archive, clientArchive({ minecraft: '1.21.4' }, files).archive);
    const plan = await inspectMrpack(archive);
    assert.deepEqual(plan.blockers, []);
    const op = { kind: 'import.commit', id: randomUUID(), instanceId: null, state: 'running',
      controller: new AbortController(), progress: {}, cancellable: true };
    owner.register(op);
    const signal = op.controller.signal;
    const task = transferFor(signal);
    const samples = [];
    async function start(confirmed = true) {
      try {
        const result = await importMrpack({
          plan, dataDir: root, instanceId, signal, confirmed,
          onProgress(progress) {
            op.progress = progress;
            samples.push(task.view());
          },
          downloadImpl: (url, options) => downloadVerified(url, { ...options, resolver,
            requestImpl: async raw => {
              calls.push(raw);
              const answer = await controls.reply?.(raw);
              if (answer) return answer;
              const bytes = raw.endsWith('/two.jar') ? second : body;
              return { status: 200, headers: {}, stream: [bytes] };
            },
          }),
        });
        op.state = 'succeeded';
        return result;
      } catch (error) {
        op.state = signal.aborted ? 'cancelled' : 'failed';
        throw error;
      } finally { owner.finish(op); }
    }
    return { op, plan, task, samples, start, view: () => task.view(), archive,
      dest: join(root, 'instances', instanceId, files[0].path) };
  }
  return { center, root, prepare, calls, controls };
}

test('cache is opt-in, persists independently of other settings and shares only verified private copies across packs', async t => {
  const { root, center, calls, prepare } = await setup(t);
  assert.equal(center.packCache, undefined);
  const cold = await prepare();
  await cold.start();
  assert.equal(cold.view().pack, undefined);
  assert.deepEqual(await status(center), defaults);
  assert.deepEqual(await readdir(center.store.root), []);
  await center.configure({ parallelism: 4, limitKiBps: 65536, gameLimitKiBps: 512 });
  assert.deepEqual(await set(center), { ...defaults, enabled: true });
  await center.configure({ parallelism: 2 });
  const a = await prepare([entry('one'), entry('two', second)]);
  await a.start();
  assert.equal(a.view().pack.reusedBytes, undefined);
  assert.deepEqual(await status(center), { ...defaults, enabled: true, files: 2, bytes: body.length + second.length });
  const persistent = await createCenter(root);
  assert.deepEqual(persistent.preferences(true), { gameLimitKiBps: 512, limitKiBps: 65536,
    parallelism: 2, effectiveLimitKiBps: 65536, limitReason: 'idle' });
  const b = await prepare([entry('two', second), { ...entry('one'), path: 'mods/private-another-name.jar' }], persistent);
  await b.start();
  const total = body.length + second.length;
  assert.deepEqual(b.view().pack, { completed: 2, total: 2, verifiedBytes: total, receivedBytes: total,
    totalBytes: total, reusedBytes: total, reusedFiles: 2 });
  assert.equal(calls.length, 3);
  assert.deepEqual(persistent.list().map(row => row.id), [b.op.id]);
  assert.ok(b.samples.every(s => s.speed === 0 && !s.packRate?.speed));
  assert.doesNotMatch(JSON.stringify(b.samples), /private|secret|https|\.jar/);
  const c = await prepare(undefined, persistent);
  await c.start();
  assert.equal(c.view().pack.reusedFiles, 1);
  assert.equal(calls.length, 3);
  const names = await readdir(persistent.packCache.root);
  assert.equal(names.length, 2);
  for (const name of names) {
    assert.match(name, /^[a-f0-9]{64}\.bin$/);
    const info = await lstat(join(persistent.packCache.root, name));
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal(info.nlink, 1);
  }
  assert.notEqual((await lstat(a.dest)).ino, (await lstat(c.dest)).ino);
  const original = await readFile(c.archive);
  await writeFile(a.dest, 'changed by owner');
  assert.deepEqual(await readFile(c.dest), body);
  const part = join(center.store.root, 'f'.repeat(64) + '.part');
  const other = join(root, 'cache/artifacts/test');
  await mkdir(join(root, 'cache/artifacts'), { recursive: true });
  await set(persistent, false);
  const disabled = await createCenter(root);
  assert.equal((await status(disabled)).enabled, false);
  await (await prepare(undefined, disabled)).start();
  assert.equal(calls.length, 4);
  for (const path of [part, other]) await writeFile(path, 'preserve');
  assert.deepEqual(await disabled.clearPackCache(allow), defaults);
  assert.deepEqual(await readFile(c.dest), body);
  assert.deepEqual(await readFile(c.archive), original);
  for (const path of [part, other]) assert.equal(await readFile(path, 'utf8'), 'preserve');
});

test('a later failure leaves verified pieces reusable, never the failed bytes or a destination', async t => {
  const { root, center, calls, controls, prepare } = await setup(t);
  await set(center);
  const files = [entry('one'), entry('two', second)];
  const first = await prepare(files);
  controls.reply = raw => raw.endsWith('/two.jar') && { status: 200, headers: {}, stream: [Buffer.alloc(second.length)] };
  await assert.rejects(first.start(), { code: 'HASH_MISMATCH' });
  assert.equal((await status(center)).files, 1);
  await assert.rejects(lstat(first.dest), { code: 'ENOENT' });
  const retry = await prepare(files);
  controls.reply = undefined;
  await retry.start();
  assert.equal(calls.length, 3);
  assert.equal(retry.view().pack.reusedBytes, body.length);
  assert.equal(retry.view().pack.verifiedBytes, body.length + second.length);
  const refused = await prepare(files);
  await assert.rejects(refused.start(false), { code: 'IMPORT_CONFIRMATION_REQUIRED' });
  assert.equal(calls.length, 3);
  assert.deepEqual(await readdir(join(root, 'instances', '.staging')), []);
});

test('small direct CDN, explicit size, all digests and exact URL are required, redirects never populate the store', async t => {
  const { center, prepare, calls, controls } = await setup(t);
  await set(center);
  const one = entry('one');
  await (await prepare([one])).start();
  const changed = entry('elsewhere');
  const signed = { ...one, downloads: [one.downloads[0] + '?signature=private'] };
  const weak = { ...one, hashes: { sha1: one.hashes.sha1 } };
  const unknown = { ...one, fileSize: undefined };
  const outside = { ...one, downloads: [one.downloads[0].replace('/data/', '/other/')] };
  const additional = { ...one, hashes: { ...one.hashes, sha256: hash(body) } };
  const extra = { ...one, hashes: { ...one.hashes, other: 'unknown' } };
  for (const file of [changed, signed, weak, unknown, outside, extra]) {
    const n = calls.length;
    const op = await prepare([file]);
    await op.start();
    assert.equal(calls.length, n + 1);
    assert.equal(op.view().pack, undefined);
  }
  assert.equal((await status(center)).files, 2);
  // Extra recognized digests must be verified as well, including on a hit.
  const included = await prepare([additional]);
  await included.start();
  assert.equal(included.view().pack.reusedFiles, 1);
  const wrong = { ...one, hashes: { ...one.hashes, sha1: '0'.repeat(40) } };
  await assert.rejects((await prepare([wrong])).start(), { code: 'HASH_MISMATCH' });
  await center.clearPackCache(allow);
  controls.reply = raw => raw.endsWith('/one.jar') ?
    { status: 302, headers: { location: one.downloads[0] + '?signature=private' }, stream: [] } : null;
  await (await prepare()).start();
  assert.equal((await status(center)).files, 0);
});

test('expired, interrupted and damaged files are discarded, verified GET restores later hits', async t => {
  const { center, calls, prepare, root } = await setup(t);
  await set(center);
  await (await prepare()).start();
  const dir = center.packCache.root;
  const path = join(dir, (await readdir(dir))[0]);
  await writeFile(path, Buffer.alloc(body.length));
  const fixed = await prepare();
  await fixed.start();
  assert.equal(calls.length, 2);
  assert.deepEqual(await readFile(path), body);
  await (await prepare()).start();
  assert.equal(calls.length, 2);
  await truncate(path, 9);
  await (await prepare()).start();
  assert.equal(calls.length, 3);
  assert.deepEqual(await readFile(path), body);
  const old = new Date(Date.now() - 169 * 3600_000);
  await utimes(path, old, old);
  await writeFile(join(dir, '.incoming-' + 'a'.repeat(32)), 'orphan', { mode: 0o600 });
  await writeFile(join(dir, 'foreign'), 'keep', { mode: 0o600 });
  const restarted = await createCenter(root);
  assert.deepEqual(await status(restarted), { ...defaults, enabled: true });
  assert.deepEqual(await readdir(dir), ['foreign']);
  await (await prepare(undefined, restarted)).start();
  assert.equal(calls.length, 4);
  await restarted.clearPackCache(allow);
  assert.deepEqual(await readdir(dir), ['foreign']);
});

test('symlinks, hardlinks, unsafe permissions and swapped cache roots fail over without touching their targets', async t => {
  const { root, center, calls, prepare } = await setup(t);
  await set(center);
  await (await prepare()).start();
  const dir = center.packCache.root;
  const name = (await readdir(dir))[0];
  const cached = join(dir, name);
  const outside = join(root, 'other.bin');
  await rename(cached, outside);
  for (const make of [symlink, link]) {
    await make(outside, cached);
    const n = calls.length;
    await (await prepare()).start();
    assert.equal(calls.length, n + 1);
    await center.clearPackCache(allow);
    assert.deepEqual(await readFile(outside), body);
    assert.deepEqual(await readdir(dir), [name]);
    await rm(cached);
  }
  await chmod(dir, 0o755);
  assert.equal((await status(center)).available, false);
  await (await prepare()).start();
  assert.deepEqual(await readdir(dir), []);
  await chmod(dir, 0o700);
  await rename(dir, dir + '-old');
  await mkdir(dir, { mode: 0o700 });
  await writeFile(cached, body, { mode: 0o600 });
  for (const swapped of [false, true]) {
    if (swapped) {
      await rename(dir, dir + '-moved');
      await symlink(dir + '-moved', dir);
    }
    assert.equal((await status(center)).available, false);
    const n = calls.length;
    await (await prepare()).start();
    assert.equal(calls.length, n + 1);
    await assert.rejects(center.clearPackCache(allow));
    assert.deepEqual(await readFile(cached), body);
  }
  assert.equal((await set(center, false)).enabled, false);
});

test('quota removes oldest entries first by bytes and count, without allocating a GiB', async t => {
  const { center, prepare } = await setup(t);
  await set(center);
  const dir = center.packCache.root;
  async function seed(n, size) {
    const path = join(dir, hash(String(n)) + '.bin');
    await writeFile(path, '', { mode: 0o600 });
    await truncate(path, size);
    const date = new Date(Date.now() - 3600_000 + n * 100);
    await utimes(path, date, date);
    return path;
  }
  const first = await seed(0, 1);
  for (let n = 1; n < 1025; n += 16) {
    await Promise.all(Array.from({ length: 16 }, (_, i) => seed(n + i, 1)));
  }
  assert.equal((await status(center)).files, 1024);
  await assert.rejects(lstat(first), { code: 'ENOENT' });
  await (await prepare()).start();
  assert.equal((await status(center)).files, 1024);
  assert.equal((await readdir(dir)).length, 1024);
  await center.clearPackCache(allow);
  const large = 8 * 1024 ** 2 - 1;
  for (let n = 1; n <= 129; n++) await seed(n, large);
  assert.equal((await status(center)).bytes, 128 * large);
  await (await prepare()).start();
  assert.equal((await status(center)).bytes, 127 * large + body.length);
});

test('two simultaneous imports of the same URL have independent files, bounded storage and no stale ticket on clear or disable', async t => {
  const { center, prepare, controls, calls } = await setup(t);
  await set(center);
  const a = await prepare(), b = await prepare();
  await Promise.all([a.start(), b.start()]);
  assert.equal((await status(center)).files, 1);
  assert.notEqual((await lstat(a.dest)).ino, (await lstat(b.dest)).ino);
  assert.deepEqual(await readFile(a.dest), body);
  assert.deepEqual(await readFile(b.dest), body);
  await center.clearPackCache(allow);
  for (const action of ['clear', 'disable']) {
    const n = calls.length;
    controls.reply = async () => {
      if (action === 'clear') await center.clearPackCache(allow);
      else { await set(center, false); await set(center); }
    };
    const transfer = await prepare();
    await transfer.start();
    assert.equal(calls.length, n + 1);
    assert.deepEqual(await readFile(transfer.dest), body);
    assert.equal((await status(center)).files, 0);
  }
});

async function interceptCopy(t, transfer, when) {
  const probe = await open(import.meta.filename, 'r');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const write = prototype.writeFile;
  let reached = false;
  t.mock.method(prototype, 'writeFile', async function (...args) {
    const result = await write.apply(this, args);
    if (!reached && transfer.task.cacheIO) {
      reached = true;
      when();
    }
    return result;
  });
  return () => reached;
}

for (const mode of ['population', 'hit']) {
  test('batch pause during cache ' + mode + ' stops local writes and resumes without another network copy', async t => {
    const { center, prepare, calls, root } = await setup(t);
    await set(center);
    if (mode === 'hit') await (await prepare()).start();
    const transfer = await prepare();
    const reached = await interceptCopy(t, transfer, () => {
      assert.equal(center.controlQueue(center.list(), 'pause', 'admin'), 1);
    });
    const done = transfer.start();
    try {
      await waitFor(() => transfer.task.waiters.size === 1);
      assert.equal(reached(), true);
      assert.equal(transfer.view().state, 'paused');
      assert.equal(transfer.view().speed, 0);
      assert.equal((await status(center)).files, mode === 'hit' ? 1 : 0);
      assert.equal((await readdir(center.packCache.root)).length, mode === 'hit' ? 1 : 0);
      const staging = join(root, 'instances/.staging');
      const [id] = await readdir(staging);
      assert.equal((await readdir(join(staging, id, 'mods'))).some(f => f.startsWith('.incoming-')), false);
      assert.equal(center.controlQueue(center.list(), 'resume', 'other'), 0);
    } finally {
      center.controlQueue(center.list(), 'resume', 'admin');
      await done;
    }
    assert.equal(calls.length, 1);
    assert.equal((await status(center)).files, mode === 'hit' ? 1 : 0);
    assert.deepEqual(await readFile(transfer.dest), body);
  });

  test('cancelling during cache ' + mode + ' removes the temporary and never falls through to GET', async t => {
    const { center, prepare, root, calls } = await setup(t);
    await set(center);
    if (mode === 'hit') await (await prepare()).start();
    const transfer = await prepare();
    const reached = await interceptCopy(t, transfer, () => transfer.op.controller.abort());
    await assert.rejects(transfer.start(), e => e.code === 'CANCELED' || e.name === 'AbortError');
    assert.equal(reached(), true);
    assert.equal(calls.length, 1);
    assert.deepEqual(await readdir(join(root, 'instances/.staging')), []);
    await assert.rejects(lstat(transfer.dest), { code: 'ENOENT' });
    assert.equal((await readdir(center.packCache.root)).length, mode === 'hit' ? 1 : 0);
  });
}

test('a disk write failure is confined to the optional cache and does not retry the GET', async t => {
  const { center, prepare, calls } = await setup(t);
  await set(center);
  const transfer = await prepare();
  const reached = await interceptCopy(t, transfer, () => { throw Object.assign(new Error('private'), { code: 'ENOSPC' }); });
  await transfer.start();
  assert.equal(reached(), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(await readdir(center.packCache.root), []);
  assert.deepEqual(await readFile(transfer.dest), body);
});

test('stale management authorization, write failure and a concurrent preferences change cannot commit settings or clear a new file', async t => {
  const { center, prepare } = await setup(t);
  await set(center);
  await (await prepare()).start();
  const storeWrite = center.store.write.bind(center.store);
  let allowPublish = false;
  const observer = t.mock.method(center.store, 'write', async (name, next, authorize) => {
    await assert.rejects(center.configure({ parallelism: 4 }), { status: 409 });
    return storeWrite(name, next, () => {
      allowPublish = false;
      authorize();
    });
  });
  allowPublish = true;
  await assert.rejects(center.configurePackCache(false, () => allowPublish), { status: 403 });
  observer.mock.restore();
  assert.equal((await status(center)).enabled, true);
  assert.equal((await center.store.read('preferences.json')).packReuse, true);
  let checks = 0;
  await assert.rejects(center.clearPackCache(() => {
    if (++checks === 4) throw ERRORS.FORBIDDEN();
  }), { status: 403 });
  assert.equal((await status(center)).files, 1);
  assert.equal(center.parallelism, 2);
  const fail = t.mock.method(center.store, 'write', async () => { throw new Error('private path'); });
  await assert.rejects(set(center, false));
  assert.equal((await status(center)).enabled, true);
  fail.mock.restore();
});

test('pack-cache HTTP contract is restricted to unscoped read+operate+admin, rechecks ACLs and exposes counts only', async t => {
  const { center, root, prepare } = await setup(t);
  const roles = { admin: ['read', 'operate', 'admin'], reader: ['read'], operator: ['read', 'operate'],
    noRead: ['operate', 'admin'], limited: ['read', 'operate', 'admin'] };
  const services = { operations: { transfers: center } };
  const { server } = createApp({
    config: { dataDir: root, limits: { authFailuresPerMinute: 10, maxBodyBytes: 16384 } },
    bus: new EventBus(), services,
    tokenStore: {
      verify(header) {
        const id = header?.slice(7);
        return roles[id] && { sessionId: id, scopes: roles[id], instanceIds: id === 'limited' ? ['only'] : null };
      },
      hasScope: (s, scope) => s.scopes.includes(scope),
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function call(method = 'GET', value, suffix = '', role = 'admin') {
    const path = suffix === '/meta' ? suffix : '/transfers/pack-cache' + suffix;
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1' + path, {
      method, headers: { authorization: 'Bearer ' + role, 'content-type': 'application/json' }, body: JSON.stringify(value),
    });
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await call('GET', undefined, '/meta')).data.capabilities.packReuse, true);
  for (const role of ['reader', 'operator', 'noRead', 'limited']) {
    for (const [method, value, suffix] of [['GET'], ['PUT', { enabled: true }], ['POST', { confirm: true }, '/clear']]) {
      assert.equal((await call(method, value, suffix, role)).status, 403);
    }
  }
  assert.equal((await call('GET', undefined, '', 'missing')).status, 401);
  assert.equal(center.packCache, undefined);
  assert.deepEqual(await call(), { status: 200, data: defaults });
  for (const params of [['PUT', { enabled: 1 }], ['PUT', { enabled: true, path: 'other' }],
    ['GET', undefined, '?a'], ['POST', {}, '/clear'], ['POST', { confirm: false }, '/clear'],
    ['POST', { confirm: true, other: 'x' }, '/clear'], ['PUT', { enabled: true }, '/other']]) {
    assert.equal((await call(...params)).status, 400);
  }
  assert.equal((await call('GET', undefined, '/clear')).status, 405);
  assert.equal((await call('DELETE')).status, 405);
  assert.deepEqual(await call('PUT', { enabled: true }), { status: 200, data: { ...defaults, enabled: true } });
  await (await prepare()).start();
  assert.deepEqual(await call(), { status: 200, data: { ...defaults, enabled: true, files: 1, bytes: body.length } });
  const installed = await prepare();
  await installed.start();
  const prior = center.clearPackCache.bind(center);
  const revoked = t.mock.method(center, 'clearPackCache', guard => {
    roles.admin = ['read', 'operate'];
    return prior(guard);
  });
  assert.equal((await call('POST', { confirm: true }, '/clear')).status, 403);
  revoked.mock.restore();
  roles.admin.push('admin');
  assert.equal((await call()).data.files, 1);
  assert.deepEqual(await call('POST', { confirm: true }, '/clear'), { status: 200, data: { ...defaults, enabled: true } });
  assert.deepEqual(await call('PUT', { enabled: false }), { status: 200, data: defaults });
  const failure = t.mock.method(center.store, 'write', async () => { throw new Error(root); });
  const response = await call('PUT', { enabled: true });
  assert.equal(response.status, 409);
  assert.ok(!JSON.stringify(response).includes(root));
  failure.mock.restore();
  assert.equal((await status(center)).enabled, false);
});

test('many selected files do not rescan the cache directory or feed local writes into the rate meter', async t => {
  const { center, prepare, calls } = await setup(t);
  await set(center);
  const dir = await opendir(center.packCache.root);
  const proto = Object.getPrototypeOf(dir);
  await dir.close();
  const iterator = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator);
  t.after(() => Object.defineProperty(proto, Symbol.asyncIterator, iterator));
  let scans = 0;
  proto[Symbol.asyncIterator] = function (...args) {
    if (this.path === center.packCache.root) scans++;
    return iterator.value.apply(this, args);
  };
  const entries = Array.from({ length: 20 }, (_, i) => entry('module-' + i));
  await (await prepare(entries)).start();
  const hit = await prepare(entries.reverse());
  const meter = t.mock.method(hit.task, 'measure');
  await hit.start();
  assert.equal(hit.view().pack.reusedFiles, entries.length);
  assert.equal(hit.view().pack.reusedBytes, entries.length * body.length);
  assert.equal(meter.mock.callCount(), 0);
  assert.equal(calls.length, entries.length);
  assert.equal(scans, 0);
  await status(center);
  assert.equal(scans, 1);
});

for (const action of ['clear', 'disable']) {
  test('an in-progress cache write is fenced by ' + action + ' without failing the import', async t => {
    const { center, calls, prepare } = await setup(t);
    await set(center);
    const file = await prepare();
    let settled;
    await interceptCopy(t, file, () => {
      settled = action === 'clear' ? center.clearPackCache(allow) : set(center, false);
    });
    await file.start();
    assert.ok(settled);
    assert.equal((await settled).files, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(await readFile(file.dest), body);
    assert.deepEqual(await readdir(center.packCache.root), []);
  });
}

test('cache directory replacement mid-read leaves no private or unverified file in the published instance', async t => {
  const { center, prepare, calls, root } = await setup(t);
  await set(center);
  await (await prepare()).start();
  const dir = center.packCache.root;
  const file = await prepare();
  const probe = await open(import.meta.filename, 'r');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const write = prototype.writeFile;
  let replaced = false;
  t.mock.method(prototype, 'writeFile', async function (...args) {
    if (!replaced && file.task.cacheIO) {
      replaced = true;
      await rename(dir, dir + '-old');
      await mkdir(dir, { mode: 0o700 });
      await writeFile(join(dir, 'untouched'), 'external');
    }
    return write.apply(this, args);
  });
  const result = await file.start();
  assert.ok(replaced);
  assert.equal(calls.length, 2);
  assert.equal((await status(center)).available, false);
  assert.deepEqual(await readFile(file.dest), body);
  assert.deepEqual(await readdir(join(result.instanceDir, 'mods')), ['secret-one.jar']);
  assert.deepEqual(await readdir(dir), ['untouched']);
  assert.deepEqual(await readdir(join(root, 'instances/.staging')), []);
});
