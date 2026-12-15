import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { get } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { createGzip, gunzipSync } from 'node:zlib';
import { bootTestBackend, startApp, closeApp, httpJson, pollOperation } from './http-boot.mjs';
import { buildLevelDat } from '../lib/nbt.mjs';
import { buildManifest } from '../../../backend/storage/manifest.js';
import { downloadBackupArchive } from '../../../backend/storage/archive.js';
import { getStorageService } from '../../../backend/storage/bootstrap.js';
import { SchedulerService } from '../../../backend/runtime/scheduler.js';
import { SessionStore } from '../../../backend/auth/sessions.js';
import { createApp } from '../../../backend/server/app.js';

const require = createRequire(new URL('../../../backend/package.json', import.meta.url));
const tar = require('tar-stream');

async function fixture(env, name) {
  const { id } = env.instanceService.create({ name, mcVersion: '1.21.4', core: 'vanilla' });
  const instance = env.instances.get(id);
  const world = path.join(instance.rootDir, 'world');
  await fs.mkdir(path.join(world, 'region'), { recursive: true });
  await fs.mkdir(path.join(world, 'empty'));
  await fs.writeFile(path.join(world, 'level.dat'), buildLevelDat({ levelName: name, versionName: '1.21.4', dataVersion: 4189 }));
  await fs.writeFile(path.join(world, 'region', 'r.0.0.mca'), `isolated-${name}`);
  return { instance, world };
}

test('exporting the same backup reuses its creation time for every tar entry and keeps the bytes stable', async t => {
  const env = bootTestBackend('repeat-export');
  t.after(() => closeApp(env));
  const { instance, world } = await fixture(env, 'Stable-archive');
  await fs.writeFile(path.join(world, '中文目录标记.txt'), '独立测试数据');
  const { base, token } = await startApp(env);
  const storage = getStorageService(env);
  const worldId = storage.listWorlds(instance.id).items[0].id;
  const read = async id => {
    const res = await fetch(`${base}/api/v1/instances/${instance.id}/backups/${id}/download`, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, 200);
    return Buffer.from(await res.arrayBuffer());
  };
  for (const created of [1_700_000_000_123, 2_200_000_000_000]) {
    storage.snapshots.now = () => created;
    const snapshot = await storage.createSnapshot(instance.id, { worldId, mode: 'stopped', clone: false });
    const first = await read(snapshot.id);
    storage.snapshots.now = () => created + 30_000;
    assert.deepEqual(await read(snapshot.id), first);
    const extract = tar.extract();
    const names = new Set();
    extract.on('entry', (header, stream, next) => {
      names.add(header.name);
      assert.equal(header.mtime.getTime(), created === 1_700_000_000_123 ? 1_700_000_000_000 : 0);
      stream.once('end', next);
      stream.resume();
    });
    await new Promise((resolve, reject) => extract.once('finish', resolve).once('error', reject).end(gunzipSync(first)));
    for (const key of ['backup.json', 'data/empty', 'data/region/r.0.0.mca', 'data/中文目录标记.txt']) assert.ok(names.has(key));
  }
});

const RESUME = 'x-blockisle-backup-resume';
const MiB = 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest();
function prefixHeader(prefix) {
  const hashes = [];
  for (let i = 0; i < prefix.length; i += MiB) hashes.push(sha(prefix.subarray(i, i + MiB)));
  return 'v1 ' + prefix.length + ' ' + sha(Buffer.concat(hashes)).toString('hex');
}

async function resumeFixture(t, bytes = 1024, extras = []) {
  const env = bootTestBackend('resume-world');
  t.after(() => closeApp(env));
  const { instance, world } = await fixture(env, 'Resume');
  const region = 'r.0.0.mca';
  await fs.writeFile(path.join(world, 'region', region), randomBytes(bytes));
  for (const [index, size] of extras.entries()) {
    await fs.writeFile(path.join(world, index + '.dat'), randomBytes(size));
  }
  const storage = getStorageService(env);
  const worldId = storage.listWorlds(instance.id).items[0].id;
  const snapshot = await storage.createSnapshot(instance.id, { worldId, mode: 'stopped', clone: false });
  const dir = path.join(storage.snapshots.layoutFor(instance.id).layout.backups, snapshot.id);
  const tokens = new SessionStore({ db: env.db });
  const grant = (scopes = ['read'], instanceIds = [instance.id]) => tokens.redeem(tokens.createPairingCode({ scopes, instanceIds }));
  const reader = grant();
  const logs = [];
  env.app = createApp({ ...env, tokenStore: tokens, logger: { error: (...args) => logs.push(args) } });
  await new Promise(resolve => env.app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + env.app.server.address().port + '/api/v1/instances/' + instance.id + '/backups/' + snapshot.id + '/download';
  const download = (value, { token = reader.token, headers, signal } = {}) => fetch(url, {
    headers: { authorization: 'Bearer ' + token, ...(value !== undefined && { [RESUME]: value }), ...headers },
    signal: signal ?? AbortSignal.timeout(10_000),
  });
  return { env, instance, dir, file: path.join(dir, 'data', 'region', region), reader, tokens, grant, logs, url, download };
}

test('backup resume joins exact gzip prefixes at block edges, within blocks and at EOF, including repeated resumes', async t => {
  const { download } = await resumeFixture(t, 2 * MiB + 77_777);
  const first = await download();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get(RESUME), 'v1');
  const whole = Buffer.from(await first.arrayBuffer());
  assert.ok(whole.length > 2 * MiB + 1234);
  let restored = whole;
  for (const length of [1, MiB, 2 * MiB + 1234, 2 * MiB + 1234, whole.length - 1, whole.length]) {
    const prefix = restored.subarray(0, length);
    const header = prefixHeader(prefix);
    const response = await download(header);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(RESUME), header);
    assert.equal(response.headers.get('content-range'), null);
    assert.equal(response.headers.get('content-type'), 'application/gzip');
    assert.equal(response.headers.get('content-disposition'), first.headers.get('content-disposition'));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const suffix = Buffer.from(await response.arrayBuffer());
    assert.equal(suffix.length, whole.length - length);
    restored = Buffer.concat([prefix, suffix]);
    assert.deepEqual(sha(restored), sha(whole));
    assert.ok(restored.equals(whole));
  }
});

test('backup resume checks scope before syntax, rejects ambiguous requests before locking and mismatches before HTTP 200', async t => {
  const { env, download, url, grant, reader, logs, dir } = await resumeFixture(t, 512 * 1024);
  const locks = t.mock.method(env.instanceLocks, 'acquire');
  const digest = 'ab'.repeat(32);
  const valid = 'v1 1 ' + digest;
  async function rejected(value, status, options) {
    const response = await download(value, options);
    assert.equal(response.status, status);
    assert.equal(response.headers.get(RESUME), null);
    assert.equal(response.headers.get('content-disposition'), null);
    const body = await response.text();
    for (const secret of [digest, dir, reader.token]) assert.ok(!body.includes(secret));
    const { error } = JSON.parse(body);
    if (status === 409) assert.equal(error.code, 'CONFLICT');
    if (status === 400) assert.equal(error.code, 'BAD_REQUEST');
  }
  await rejected('bad', 401, { token: 'invalid' });
  await rejected('bad', 403, grant(['operate']));
  await rejected(valid, 403, grant(['read'], ['other']));
  for (const value of ['', 'v1', 'v2 1 ', 'v1 0 ', 'v1 01 ', 'v1 -1 ', 'v1 1.0 ', 'v1 2147483649 ', 'v1  1 ', 'v1 1  ', 'v1\t1 ']) {
    await rejected(value + digest, 400);
  }
  for (const value of ['', 'v1', 'v1 1 ' + digest.toUpperCase(), valid.slice(0, -1), valid + '0', valid + ', ' + valid]) {
    await rejected(value, 400);
  }
  for (const headers of [{ range: 'bytes=1-' }, { 'if-range': '"old"' }]) await rejected(valid, 400, { headers });
  const repeated = await new Promise((resolve, reject) => {
    get(url, { headers: { authorization: 'Bearer ' + reader.token, [RESUME]: [valid, valid] } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.equal(repeated, 400);
  assert.equal(locks.mock.callCount(), 0);
  await rejected(valid, 409);
  await rejected('v1 2147483648 ' + digest, 409);
  assert.equal(locks.mock.callCount(), 2);
  assert.deepEqual(logs, []);
});

// Keep real descriptors, locks, verification and zlib. Inject only into a
// single snapshot entry so we can stop deterministically before headers.
function interceptHandle(t, file, intercept) {
  const open = fs.open;
  return t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) intercept(handle);
    return handle;
  });
}

function interceptRegion(t, file, intercept) {
  return interceptHandle(t, file, handle => {
    const read = handle.createReadStream.bind(handle);
    handle.createReadStream = options => intercept(handle, () => read(options));
  });
}

test('small entries keep exact gzip bytes across short reads, empty files and both sides of 64 KiB', async t => {
  const size = 64 * 1024;
  const { download, file, dir } = await resumeFixture(t, size, [0, 1, size - 1, size + 1, ...Array(16).fill(size)]);
  const expected = Buffer.from(await (await download()).arrayBuffer());
  assert.ok(expected.length > MiB + 123);
  const handles = [];
  let reads = 0, streams = 0;
  interceptHandle(t, file, handle => {
    handles.push(handle);
    handle.createReadStream = () => assert.fail('small file opened a second stream');
    const read = handle.read.bind(handle);
    handle.read = (buffer, offset, length) => {
      reads++;
      assert.ok(buffer.length <= size + 1);
      return read(buffer, offset, Math.min(length, 1979));
    };
  });
  interceptRegion(t, path.join(dir, 'data', '3.dat'), (_handle, read) => { streams++; return read(); });
  for (const offset of [0, MiB + 123, expected.length]) {
    const response = await download(offset ? prefixHeader(expected.subarray(0, offset)) : undefined);
    assert.equal(response.status, 200);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected.subarray(offset)));
  }
  assert.equal(streams, 3);
  assert.equal(handles.length, 3);
  assert.ok(reads > 90 && handles.every(handle => handle.fd === -1));
});

test('growth, truncation, wrong bytes and a changed stat during small-file replay cannot produce clean EOF', async t => {
  const { download, env, instance, file, logs } = await resumeFixture(t);
  const header = prefixHeader(Buffer.from(await (await download()).arrayBuffer()));
  for (const fault of ['grow', 'truncate', 'corrupt', 'changed']) {
    let descriptor;
    const hook = interceptHandle(t, file, handle => {
      descriptor = handle;
      const read = handle.read.bind(handle);
      handle.read = async (buffer, offset, length) => {
        const result = await read(buffer, offset, length);
        if (offset === 0) {
          if (fault === 'grow') await fs.appendFile(file, '!');
          if (fault === 'truncate') return { bytesRead: 0, buffer };
          if (fault === 'corrupt') buffer[0] ^= 1;
          if (fault === 'changed') await fs.utimes(file, 1, 1);
        }
        return result;
      };
    });
    const response = await download(header);
    hook.mock.restore();
    assert.equal(response.status, 400, fault);
    assert.equal(response.headers.get(RESUME), null);
    assert.equal((await response.json()).error.code, 'STORAGE_ARCHIVE_INVALID');
    assert.equal(descriptor.fd, -1);
    assert.equal(env.instanceLocks.inspect(instance.id), null);
    if (fault === 'grow') await fs.truncate(file, 1024);
  }
  assert.deepEqual(logs, []);
});

test('a blocked destination stops small-file read-ahead and abort releases the pending entry', { timeout: 10_000 }, async t => {
  const { env, instance, dir } = await resumeFixture(t, 1024, Array(32).fill(64 * 1024));
  const handles = [];
  const opened = Promise.withResolvers();
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0].startsWith(path.join(dir, 'data') + path.sep)) {
      handles.push(handle);
      opened.resolve();
    }
    return handle;
  });
  const blocked = Promise.withResolvers();
  const destination = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, done) { blocked.resolve(done); },
  });
  destination.writeHead = status => assert.equal(status, 200);
  const controller = new AbortController();
  const result = downloadBackupArchive(getStorageService(env).snapshots, instance.id, path.basename(dir), destination,
    { signal: controller.signal, authorize() {} });
  const done = await blocked.promise;
  await opened.promise;
  // Hold the very first gzip write. Even with a fast disk, the producer must
  // wait for drain well before it reaches the last file.
  await delay(80);
  controller.abort();
  await assert.rejects(result);
  done();
  assert.ok(destination.destroyed);
  assert.ok(handles.length > 0 && handles.length < 32);
  assert.ok(handles.every(handle => handle.fd === -1));
});

test('revocation or disconnect during a small read releases the descriptor and lock before a new export', { timeout: 10_000 }, async t => {
  const { download, env, instance, file, logs, grant, tokens } = await resumeFixture(t, 32768);
  const expected = Buffer.from(await (await download()).arrayBuffer());
  const header = prefixHeader(expected);
  for (const revoke of [true, false]) {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const hook = interceptHandle(t, file, handle => {
      const read = handle.read.bind(handle);
      handle.read = async (...args) => {
        started.resolve(handle);
        await release.promise;
        return read(...args);
      };
    });
    const controller = new AbortController();
    const live = grant();
    const request = download(header, { token: live.token, signal: controller.signal });
    const handle = await started.promise;
    hook.mock.restore();
    if (revoke) tokens.revoke(live.sessionId);
    else controller.abort();
    release.resolve();
    if (revoke) {
      const denied = await request;
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get(RESUME), null);
    } else await assert.rejects(request, { name: 'AbortError' });
    assert.ok(Buffer.from(await (await download()).arrayBuffer()).equals(expected));
    assert.equal(handle.fd, -1);
    assert.equal(env.instanceLocks.inspect(instance.id), null);
  }
  assert.deepEqual(logs, []);
});

test('disconnect during prefix replay aborts the active file, releases its lock and allows a queued export', { timeout: 10_000 }, async t => {
  const { env, download, instance, file, logs } = await resumeFixture(t, MiB);
  const expected = Buffer.from(await (await download()).arrayBuffer());
  const started = Promise.withResolvers();
  const open = interceptRegion(t, file, handle => {
    const source = new Readable({ read() {} });
    source.push(randomBytes(64 * 1024));
    started.resolve({ source, handle });
    return source;
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const request = download(prefixHeader(expected), { signal: controller.signal });
  const { source, handle } = await started.promise;
  open.mock.restore();
  assert.equal(env.instanceLocks.inspect(instance.id)?.purpose, 'storage-write');
  const queued = Promise.withResolvers();
  const acquire = env.instanceLocks.acquire.bind(env.instanceLocks);
  t.mock.method(env.instanceLocks, 'acquire', (...args) => {
    queued.resolve();
    return acquire(...args);
  });
  const next = download();
  await queued.promise;
  assert.equal(source.destroyed, false);
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  const response = await next;
  assert.equal(response.status, 200);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected));
  assert.equal(source.destroyed, true);
  assert.equal(handle.fd, -1);
  assert.equal(env.instanceLocks.inspect(instance.id), null);
  assert.deepEqual(logs, []);
});

test('revocation while waiting for a lock or replaying a matching prefix cannot deliver the archive', async t => {
  const { env, instance, download, file, reader, grant, tokens, logs } = await resumeFixture(t, 512 * 1024);
  const bytes = Buffer.from(await (await download()).arrayBuffer());
  const header = prefixHeader(bytes.subarray(0, 256 * 1024));
  const lock = await env.instanceLocks.acquire(instance.id, { purpose: 'storage-write' });
  const open = t.mock.method(fs, 'open');
  const pending = download(header);
  try {
    const deadline = Date.now() + 2000;
    while (!env.services.instanceMaintenance.isBusy(instance.id) && Date.now() < deadline) await delay(5);
    assert.ok(env.services.instanceMaintenance.isBusy(instance.id));
    tokens.revoke(reader.sessionId);
  } finally {
    await lock.release();
  }
  const denied = await pending;
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get(RESUME), null);
  await denied.arrayBuffer();
  assert.equal(open.mock.callCount(), 0);
  open.mock.restore();
  const live = grant();
  interceptRegion(t, file, (_handle, read) => read().once('data', () => tokens.revoke(live.sessionId)));
  const revoked = await download(header, live);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers.get(RESUME), null);
  assert.equal((await revoked.json()).error.code, 'UNAUTHORIZED');
  assert.equal(env.instanceLocks.inspect(instance.id), null);
  assert.deepEqual(logs, []);
});

test('a corrupt source never becomes a successful empty suffix or clean EOF, and I/O errors stay private', async t => {
  const { env, instance, download, dir, file, logs } = await resumeFixture(t, 256 * 1024);
  const whole = Buffer.from(await (await download()).arrayBuffer());
  const changed = await fs.readFile(file);
  changed[changed.length - 1] ^= 1;
  await fs.writeFile(file, changed);
  const end = await download(prefixHeader(whole));
  assert.equal(end.status, 400);
  assert.equal(end.headers.get(RESUME), null);
  assert.equal((await end.json()).error.code, 'STORAGE_ARCHIVE_INVALID');
  const partial = await download(prefixHeader(whole.subarray(0, 10)));
  assert.equal(partial.status, 200);
  await assert.rejects(partial.arrayBuffer());
  assert.equal(env.instanceLocks.inspect(instance.id), null);
  for (const name of ['manifest.jsonl.gz', 'meta.json']) {
    const target = path.join(dir, name);
    await fs.rename(target, target + '.hidden');
    const response = await download(prefixHeader(whole));
    assert.equal(response.status, name === 'meta.json' ? 404 : 500);
    const body = await response.text();
    assert.ok(!body.includes(dir));
    assert.equal(JSON.parse(body).error.details, undefined);
    await fs.rename(target + '.hidden', target);
  }
  assert.deepEqual(logs, []);
});

test('aborting a streamed world archive releases the instance lock without changing the snapshot', async t => {
  const env = bootTestBackend('abort-world-export');
  t.after(() => closeApp(env));
  const { instance, world } = await fixture(env, 'Cancel-download');
  await fs.writeFile(path.join(world, 'region', 'r.0.1.mca'), randomBytes(12 * 1024 * 1024));
  const { base, token } = await startApp(env);
  const storage = getStorageService(env);
  const worldId = storage.listWorlds(instance.id).items[0].id;
  const snapshot = await storage.createSnapshot(instance.id, { worldId, mode: 'stopped', clone: false });
  const { manifestSha256 } = storage.repo.getSnapshot(instance.id, snapshot.id);
  assert.match(manifestSha256, /^[a-f0-9]{64}$/);
  const endpoint = `/api/v1/instances/${instance.id}/backups/${snapshot.id}`;
  let resume;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const headers = { authorization: 'Bearer ' + token };
    if (attempt === 2) headers[RESUME] = resume;
    const response = await fetch(base + endpoint + '/download', {
      headers,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(RESUME), headers[RESUME] ?? 'v1');
    const reader = response.body.getReader();
    const { value } = await reader.read();
    assert.ok(value.byteLength);
    if (attempt === 1) resume = prefixHeader(value);
    assert.equal(env.instanceLocks.inspect(instance.id)?.purpose, 'storage-write');
    if (attempt === 0) controller.abort();
    else await reader.cancel();
    reader.releaseLock();
    const deadline = Date.now() + 5000;
    while (env.instanceLocks.inspect(instance.id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(env.instanceLocks.inspect(instance.id), null);
    const row = storage.repo.getSnapshot(instance.id, snapshot.id);
    assert.equal(row.state, 'ready');
    assert.equal(row.manifestSha256, manifestSha256);
  }
  const next = await httpJson(base, token, 'POST', endpoint + '/verify', {});
  assert.equal(next.status, 200);
  assert.equal(next.body.ok, true);
});

function malformedBackup(entry, bytes = Buffer.from('altered')) {
  const pack = tar.pack();
  const out = pack.pipe(createGzip());
  const chunks = [];
  pack.entry({ name: 'backup.json' }, JSON.stringify({
    format: 'mc001.backup-archive.v1', instance: { gameVersion: '1.21.4', core: { type: 'vanilla' } },
    fileCount: 1, totalBytes: bytes.length, manifestHash: 'a'.repeat(64), directoryHash: '0'.repeat(64),
  }));
  pack.entry({ name: entry }, bytes);
  pack.finalize();
  return (async () => {
    for await (const chunk of out) chunks.push(chunk);
    return Buffer.concat(chunks);
  })();
}

test('browser-compatible HTTP archive transfer, protected restore, ACL and rejected unsafe archives', async t => {
  const env = bootTestBackend('archive-transfer');
  t.after(() => closeApp(env));
  const a = await fixture(env, 'Archive-A');
  const b = await fixture(env, 'Archive-B');
  const { base, tokens } = await startApp(env, { sessions: [
    { token: 'a'.repeat(40), scopes: ['read', 'operate'], actor: 'archive-op', instanceIds: [a.instance.id] },
    { token: 'b'.repeat(40), scopes: ['read'], actor: 'archive-read', instanceIds: [a.instance.id] },
  ] });
  const [operator, reader] = tokens.map(entry => entry.token);
  const uri = `/api/v1/instances/${a.instance.id}`;
  const endpoint = `${uri}/backups`;
  const req = (method, route, body) => httpJson(base, operator, method, route, body);
  const original = await buildManifest(a.world);
  const peerBefore = await buildManifest(b.world);
  const worlds = await req('GET', `${uri}/worlds`);
  const worldId = worlds.body.items[0].id;
  const creation = await req('POST', endpoint, { worldId, clone: false });
  assert.equal(creation.status, 202);
  assert.equal((await pollOperation(base, operator, creation.body.operation.id)).state, 'succeeded');
  const [backup] = (await req('GET', endpoint)).body.items;

  const download = await fetch(`${base}${endpoint}/${backup.id}/download`, { headers: { authorization: `Bearer ${reader}` }, signal: AbortSignal.timeout(5000) });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment; filename="mc001-backup-[a-f0-9-]+\.tar\.gz"/);
  assert.equal(download.headers.get('content-type'), 'application/gzip');
  const exported = Buffer.from(await download.arrayBuffer());
  assert.deepEqual([...exported.subarray(0, 2)], [0x1f, 0x8b]);
  const upload = (body, token = operator) => fetch(`${base}${endpoint}/import?worldId=${worldId}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/gzip' }, body,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal((await upload(exported, reader)).status, 403);
  const other = await fetch(`${base}/api/v1/instances/${b.instance.id}/backups/${backup.id}/download`, {
    headers: { authorization: `Bearer ${operator}` },
  });
  assert.equal(other.status, 403);
  for (const bad of [
    exported.subarray(0, exported.length - 12),
    await malformedBackup('data/../outside.txt'),
    await malformedBackup('data/level.dat'),
  ]) {
    const response = await upload(bad);
    assert.equal(response.status, 400, JSON.stringify(await response.json()));
  }
  assert.equal((await req('GET', endpoint)).body.items.length, 1);
  assert.ok((await fs.readdir(path.join(a.instance.rootDir, '.mc-tools/backups'))).every(name => !name.startsWith('.staging')));
  assert.equal((await buildManifest(a.world)).manifestHash, original.manifestHash);

  const importedResponse = await upload(exported);
  assert.equal(importedResponse.status, 201, importedResponse.ok ? undefined : JSON.stringify(await importedResponse.clone().json()));
  const { snapshot } = await importedResponse.json();
  assert.equal(snapshot.source, 'imported');
  assert.equal(snapshot.worldId, worldId);
  assert.notEqual(snapshot.id, backup.id);
  assert.equal(snapshot.consistency, 'unknown');
  assert.equal((await req('GET', endpoint)).body.items.find(item => item.id === snapshot.id).source, 'imported');
  const verified = await req('POST', `${endpoint}/${snapshot.id}/verify`, {});
  assert.equal(verified.body.manifestHash, original.manifestHash);
  assert.equal(verified.body.ok, true);
  const marker = path.join(a.world, 'after-export.txt');
  await fs.writeFile(marker, 'irreversible without preservation');
  const changed = await buildManifest(a.world);
  const restore = await req('POST', `${endpoint}/${snapshot.id}/restore`, { preRestoreSnapshot: false });
  assert.equal(restore.status, 202);
  const operation = await pollOperation(base, operator, restore.body.operation.id);
  assert.equal(operation.state, 'succeeded', JSON.stringify(operation.error));
  const [job] = (await req('GET', `${uri}/restores`)).body.items;
  assert.ok(job.preRestoreSnapshotId);
  assert.equal((await buildManifest(a.world)).manifestHash, original.manifestHash);
  await fs.access(path.join(a.world, 'empty'));
  const preserved = await req('POST', `${endpoint}/${job.preRestoreSnapshotId}/verify`, {});
  assert.equal(preserved.body.manifestHash, changed.manifestHash);
  assert.equal((await req('DELETE', `${endpoint}/${job.preRestoreSnapshotId}`)).status, 409);
  const removed = await req('DELETE', `${endpoint}/${backup.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.deleted, true);
  assert.equal((await buildManifest(b.world)).manifestHash, peerBefore.manifestHash);
  assert.equal(env.instanceLocks.inspect(a.instance.id), null);
});

test('backup list, detail and delete report one protection reason even when a ready snapshot becomes the newest', async t => {
  const env = bootTestBackend('archive-delete-protection');
  t.after(() => closeApp(env));
  const { instance } = await fixture(env, 'Archive-Protection');
  const { base, token } = await startApp(env, {});
  const instancePath = `/api/v1/instances/${instance.id}`;
  const backups = `${instancePath}/backups`;
  const req = (method, url, body) => httpJson(base, token, method, url, body);
  const { body: { items: [world] } } = await req('GET', `${instancePath}/worlds`);
  async function save() {
    const response = await req('POST', backups, { worldId: world.id, clone: false });
    assert.equal(response.status, 202);
    const operation = await pollOperation(base, token, response.body.operation.id);
    assert.equal(operation.state, 'succeeded');
    return (await req('GET', backups)).body.items[0];
  }
  async function row(id) {
    return (await req('GET', `${backups}/${id}`)).body.snapshot;
  }
  async function blocked(id, reason) {
    const result = await req('DELETE', `${backups}/${id}`);
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, 'STORAGE_SNAPSHOT_PROTECTED');
    assert.equal(result.body.error.details.reason, reason);
    assert.equal((await row(id)).deleteProtection.reason, reason);
  }

  const stale = await save();
  assert.deepEqual(stale.deleteProtection, { reason: 'latest' });
  await blocked(stale.id, 'latest');
  const newer = await save();
  assert.equal((await row(stale.id)).deleteProtection, null);

  // A failed newer snapshot is not a replacement for the last usable one.
  env.db.prepare("UPDATE storage_snapshots SET state='failed' WHERE instance_id=? AND id=?").run(instance.id, newer.id);
  await blocked(stale.id, 'latest');
  const restore = await req('POST', `${backups}/${stale.id}/restore`, {});
  assert.equal((await pollOperation(base, token, restore.body.operation.id)).state, 'succeeded');
  const [job] = (await req('GET', `${instancePath}/restores`)).body.items;
  const history = (await req('GET', backups)).body.items;
  assert.deepEqual(history.find(item => item.id === job.preRestoreSnapshotId).deleteProtection, { reason: 'pre-restore' });
  assert.deepEqual(history.find(item => item.id === stale.id).deleteProtection, { reason: 'referenced-by-restore' });
  await blocked(job.preRestoreSnapshotId, 'pre-restore');
  await blocked(stale.id, 'referenced-by-restore');
  assert.equal(env.instanceLocks.inspect(instance.id), null);
});

test('HTTP save plan and backup plan show actual outcome, next run, and changing retention', async t => {
  const env = bootTestBackend('archive-schedules');
  t.after(() => closeApp(env));
  const { instance, world } = await fixture(env, 'Schedule-A');
  const responses = [];
  const first = '[00:00:01] [Server thread/INFO]: <fixture> Saved the game';
  const second = '[00:00:02] [Server thread/INFO]: Saved the game';
  env.services.processManager.consoleCommand = async (_id, line, { expect }) => {
    assert.equal(line, 'save-all flush');
    const output = responses.shift();
    return { output, matched: expect.test(output), timedOut: false };
  };
  env.services.scheduler = new SchedulerService({
    db: env.db, instances: env.instances, processManager: env.services.processManager, audit: env.audit, bus: env.bus, locks: env.instanceLocks,
    storageProvider: async () => getStorageService({ services: env.services, config: env.config, bus: env.bus }),
  });
  const { base, token } = await startApp(env, {});
  const req = (method, route, body) => httpJson(base, token, method, route, body);
  const uri = `/api/v1/instances/${instance.id}`;
  const secondary = path.join(path.dirname(world), 'resource-world');
  await fs.mkdir(secondary);
  await fs.writeFile(path.join(secondary, 'level.dat'), buildLevelDat({ levelName: 'Resources', versionName: '1.21.4', dataVersion: 4189 }));
  const worlds = await req('GET', `${uri}/worlds`);
  const worldId = worlds.body.items.find(item => item.relPath === 'resource-world').id;
  const mainWorldId = worlds.body.items.find(item => item.relPath === 'world').id;
  const running = () => env.instances.setState(instance.id, 'running', null, Date.now());
  const forceDue = id => env.db.prepare('UPDATE instance_schedule SET next_run_at_ms = 1 WHERE id = ?').run(id);

  assert.equal((await req('POST', `${uri}/actions`, { action: 'save' })).status, 409);
  running();
  responses.push(first, second);
  assert.equal((await req('POST', `${uri}/actions`, { action: 'save' })).status, 409);
  assert.equal((await req('POST', `${uri}/actions`, { action: 'save' })).body.result.saved, true);
  const { body: { schedule: save } } = await req('POST', `${uri}/schedules`, { kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' });
  responses.push(first, second);
  forceDue(save.id);
  await env.services.scheduler.tick();
  forceDue(save.id);
  await env.services.scheduler.tick();
  const { body: { schedule } } = await req('POST', `${uri}/schedules`, {
    kind: 'snapshot', rrule: 'FREQ=MINUTELY;INTERVAL=1', snapshotOptions: { worldId, mode: 'auto', retention: { keepLast: 2 } },
  });
  const patch = await req('PATCH', `${uri}/schedules/${schedule.id}`, { snapshotOptions: { worldId, mode: 'auto', retention: { keepLast: 0, maxAgeMs: 86_400_000 } } });
  assert.equal(patch.body.schedule.snapshotOptions.retention.maxAgeMs, 86_400_000);
  const updateCount = await req('PATCH', `${uri}/schedules/${schedule.id}`, { snapshotOptions: { worldId, mode: 'auto', retention: { keepLast: 1 } } });
  assert.equal(updateCount.body.schedule.snapshotOptions.retention.keepLast, 1);
  const status = await req('PATCH', `${uri}/schedules/${save.id}`, { enabled: false });
  assert.equal(status.body.schedule.nextRunAtMs, null);

  env.services.processManager.status = () => ({ running: true });
  env.services.processManager.adapterFor = () => ({ capability: () => 'unsupported' });
  forceDue(schedule.id);
  await env.services.scheduler.tick();
  const deferred = (await req('GET', `${uri}/schedules`)).body.items.find(item => item.id === schedule.id);
  assert.equal(deferred.lastResult.state, 'skipped');
  assert.equal(deferred.lastResult.reason, 'hot-unavailable');
  assert.ok(deferred.nextRunAtMs > Date.now());

  env.services.processManager.status = () => ({ running: false });
  env.instances.setState(instance.id, 'stopped', null, Date.now());
  const manual = await req('POST', `${uri}/backups`, { worldId, clone: false });
  assert.equal((await pollOperation(base, token, manual.body.operation.id)).state, 'succeeded');
  const storage = getStorageService({ services: env.services, config: env.config, bus: env.bus });
  const peerWorldSnapshots = [
    await storage.createScheduledSnapshot(instance.id, { worldId: mainWorldId, clone: false }),
    await storage.createScheduledSnapshot(instance.id, { worldId: mainWorldId, clone: false }),
  ];
  forceDue(schedule.id);
  await env.services.scheduler.tick();
  await fs.writeFile(path.join(world, 'scheduled-marker.txt'), 'safe fixture');
  forceDue(schedule.id);
  await env.services.scheduler.tick();
  const results = (await req('GET', `${uri}/schedules`)).body.items;
  const auto = results.find(item => item.id === schedule.id);
  assert.equal(auto.lastResult.state, 'succeeded');
  assert.equal(auto.lastResult.consistency, 'stopped');
  assert.deepEqual(auto.history.map(item => item.state), ['succeeded', 'succeeded', 'skipped']);
  assert.deepEqual(results.find(item => item.id === save.id).history.map(item => item.state), ['succeeded', 'failed']);
  const backups = (await req('GET', `${uri}/backups`)).body.items;
  assert.deepEqual(backups.filter(item => item.worldId === worldId).map(item => item.kind).sort(), ['manual', 'scheduled']);
  assert.equal(backups.find(item => item.id === auto.lastResult.snapshotId).worldId, worldId);
  assert.deepEqual(new Set(backups.filter(item => item.worldId === mainWorldId).map(item => item.id)),
    new Set(peerWorldSnapshots.map(item => item.id)));
});

test('same-instance save and backup plans due together execute sequentially without starvation', async t => {
  const env = bootTestBackend('archive-same-slot');
  t.after(() => closeApp(env));
  const { instance } = await fixture(env, 'Same-Slot');
  env.instances.setState(instance.id, 'running', null, Date.now());
  const events = [];
  const scheduler = new SchedulerService({
    db: env.db, instances: env.instances, locks: env.instanceLocks, audit: env.audit, bus: env.bus,
    processManager: { async consoleCommand() {
      events.push('save-start');
      await new Promise(resolve => setTimeout(resolve, 20));
      events.push('save-end');
      return { matched: true, output: '[00:00:00] [Server thread/INFO]: Saved the game' };
    } },
    storageProvider: async () => ({ async createScheduledSnapshot() {
      events.push('snapshot');
      throw Object.assign(new Error('fixture hot unavailable'), { code: 'STORAGE_QUIESCE_UNSUPPORTED' });
    } }),
  });
  const rule = { rrule: 'FREQ=DAILY;BYHOUR=3;BYMINUTE=0' };
  const save = scheduler.create(instance.id, { ...rule, kind: 'save' });
  const backup = scheduler.create(instance.id, { ...rule, kind: 'snapshot' });
  for (const id of [save.id, backup.id]) env.db.prepare('UPDATE instance_schedule SET next_run_at_ms = 1 WHERE id = ?').run(id);
  await scheduler.tick();
  assert.deepEqual(events, ['save-start', 'save-end', 'snapshot']);
  assert.equal(scheduler.get(save.id).lastResult.state, 'succeeded');
  assert.equal(scheduler.get(backup.id).lastResult.reason, 'hot-unavailable');
  assert.equal(scheduler.get(save.id).nextRunAtMs, scheduler.get(backup.id).nextRunAtMs);
});

test('disabled backups also close legacy storage aliases while save actions and plans remain available', async t => {
  const env = bootTestBackend('archive-explicitly-off', { backupsEnabled: false });
  t.after(() => closeApp(env));
  const { instance } = await fixture(env, 'Archive-Off');
  const output = '[00:00:00] [Server thread/INFO]: Saved the game';
  env.services.scheduler = new SchedulerService({
    db: env.db, instances: env.instances, audit: env.audit, bus: env.bus, locks: env.instanceLocks,
    snapshotsEnabled: false, storageProvider: async () => null,
    processManager: { async consoleCommand(_id, _command, { expect }) { return { matched: expect.test(output), output }; } },
  });
  const { base, token } = await startApp(env, {});
  const req = (method, route, body) => httpJson(base, token, method, route, body);
  const instancePath = `/api/v1/instances/${instance.id}`;
  const storagePath = `/api/v1/storage/instances/${instance.id}`;
  assert.deepEqual((await req('GET', `${storagePath}/capabilities`)).body, { hotBackup: false });
  for (const [method, endpoint, payload] of [
    ['GET', `${instancePath}/backups`], ['GET', `${storagePath}/backups`], ['GET', `${storagePath}/worlds`],
    ['POST', `${storagePath}/reindex`, {}], ['POST', `${storagePath}/backups/import`, {}],
    ['GET', `${storagePath}/backups/00000000-0000-4000-8000-000000000000/download`],
  ]) {
    const response = await req(method, endpoint, payload);
    assert.equal(response.status, 501, `${method} ${endpoint}`);
    assert.equal(response.body.error.code, 'NOT_IMPLEMENTED');
  }
  env.instances.setState(instance.id, 'running', null, Date.now());
  assert.equal((await req('POST', `${instancePath}/actions`, { action: 'save' })).body.result.saved, true);
  assert.equal((await req('POST', `${instancePath}/schedules`, { kind: 'save', rrule: 'FREQ=DAILY' })).status, 201);
  assert.equal((await req('POST', `${instancePath}/schedules`, { kind: 'snapshot', rrule: 'FREQ=DAILY' })).status, 501);
});

test('retention preview never applies a policy and exactly predicts the eligible unprotected deletes', async t => {
  const env = bootTestBackend('archive-retention-protection');
  t.after(() => closeApp(env));
  const a = await fixture(env, 'Retention-A');
  const b = await fixture(env, 'Retention-B');
  const secondary = path.join(path.dirname(a.world), 'world2');
  await fs.mkdir(secondary);
  await fs.writeFile(path.join(secondary, 'level.dat'), buildLevelDat({ levelName: 'Wintry woods', versionName: '1.21.4', dataVersion: 4189 }));
  const { base, token } = await startApp(env);
  const uri = `/api/v1/instances/${a.instance.id}`;
  const peerUri = `/api/v1/instances/${b.instance.id}`;
  const call = (method, route, body) => httpJson(base, token, method, route, body);
  const worlds = (await call('GET', `${uri}/worlds`)).body.items;
  const main = worlds.find(world => world.relPath === 'world');
  const other = worlds.find(world => world.relPath === 'world2');
  const snapshot = async (instanceUri, worldId) => {
    const result = await call('POST', `${instanceUri}/backups?sync=1`, { worldId, clone: false });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.snapshot.id;
  };
  const peerId = await snapshot(peerUri);
  const referenced = await snapshot(uri, main.id);
  const explicit = await snapshot(uri, main.id);
  const remove1 = await snapshot(uri, main.id);
  const remove2 = await snapshot(uri, other.id);
  const latestOther = await snapshot(uri, other.id);
  const restored = await call('POST', `${uri}/backups/${referenced}/restore?sync=1`, {});
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const safety = restored.body.restore.preRestoreSnapshotId;
  const latest = await snapshot(uri, main.id);
  const list = async () => (await call('GET', `${uri}/backups`)).body.items.map(item => item.id);
  const before = await list();
  const preserved = new Set([latest, latestOther, safety, explicit, referenced]);
  const policy = { keepLast: before.length, maxTotalBytes: 1, keepPreRestore: false, protectIds: [explicit] };
  const preview = await call('POST', `${uri}/retention/preview`, { policy, apply: true });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const plan = preview.body.retention;
  assert.equal(plan.preview, true);
  assert.deepEqual(await list(), before);
  assert.deepEqual(new Set(plan.kept.map(item => item.snapshotId)), preserved);
  assert.ok(plan.kept.every(item => item.reason === 'protected'));
  assert.deepEqual(new Set(plan.deleted.map(item => item.snapshotId)), new Set([remove1, remove2]));

  const applied = await call('POST', `${uri}/retention/apply`, { policy });
  assert.equal(applied.body.retention.preview, false);
  assert.deepEqual(applied.body.retention.deleted, plan.deleted.map(({ snapshotId, reason }) => ({ snapshotId, reason })));
  assert.deepEqual(applied.body.retention.skipped, []);
  assert.deepEqual(new Set(await list()), preserved);
  const legacyRemoval = await snapshot(uri, main.id);
  const legacyLatest = await snapshot(uri, main.id);
  const legacy = await call('POST', `${uri}/retention`, { policy: { ...policy, keepLast: 20 }, apply: true });
  assert.equal(legacy.body.retention.preview, false);
  assert.ok(legacy.body.retention.deleted.some(item => item.snapshotId === legacyRemoval));
  assert.ok((await list()).includes(legacyLatest));
  assert.deepEqual((await call('GET', `${peerUri}/backups`)).body.items.map(item => item.id), [peerId]);
});
