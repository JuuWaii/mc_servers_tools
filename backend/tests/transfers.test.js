import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { ERRORS } from '../core/errors.js';
import { ALL_SCOPES, generateToken } from '../auth/token.js';
import { SessionStore } from '../auth/sessions.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { OperationService } from '../runtime/operations.js';
import { JavaProvisioner } from '../runtime/java-provisioner.js';
import { saveCoreLibraryDownload } from '../sources/core-library.mjs';
import { removeCached } from '../sources/cache.mjs';
import { MarketplaceAttempts } from '../sources/marketplace-attempts.mjs';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { TransferCenter, transferFor } from '../sources/transfer-center.mjs';
import { downloadWithRetries } from '../sources/verified-transfer.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-transfer-acl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const center = new TransferCenter(root);
  await center.initialize();
  const sessions = {
    owner: { scopes: ['read', 'operate', 'admin'], instanceIds: null },
    reader: { scopes: ['read'], instanceIds: ['A'] },
    viewer: { scopes: ['read', 'admin'], instanceIds: null },
    noRead: { scopes: ['operate', 'admin'], instanceIds: null },
    globalOperator: { scopes: ['read', 'operate'], instanceIds: null },
    operator: { scopes: ['read', 'operate'], instanceIds: ['A'] },
    limited: { scopes: ['read', 'operate', 'admin'], instanceIds: ['B'] },
  };
  const tokenStore = {
    verify: value => {
      const key = value?.slice(7);
      return Object.hasOwn(sessions, key) ? { ...sessions[key], sessionId: key } : null;
    },
    hasScope: (session, scope) => session.scopes.includes(scope),
  };
  const app = createApp({
    config: { dataDir: root, port: 0, host: '127.0.0.1', limits: { maxBodyBytes: 65536, authFailuresPerMinute: 100,
      requestTimeoutMs: 10000, headersTimeoutMs: 5000, keepAliveTimeoutMs: 1000 } },
    bus: new EventBus({ bufferSize: 10 }), tokenStore,
    services: {
      operations: { transfers: center }, instances: { get: id => id === 'deleted' ? null : { name: '服务器 ' + id } },
      marketplaceAttempts: { assertOperationAccess(session, id) {
        if (id === 'private' && session.sessionId !== 'operator') throw ERRORS.OPERATION_NOT_FOUND();
      } },
    },
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise(resolve => app.server.close(resolve)));
  const request = async (role, path = '', body) => {
    const result = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/v1/transfers' + path, {
      method: body ? 'PUT' : path ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + role, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: result.status, body: await result.json() };
  };
  function register(id, instanceId, kind = 'core.install') {
    const op = { controller: new AbortController(), id, kind, instanceId, state: 'running',
      progress: { phase: 'download', url: 'private-path', detail: 'private-path' }, cancellable: true };
    center.register(op);
    const task = transferFor(op.controller.signal);
    task.status = 'downloading';
    task.hasFile = true;
    task.measure(400, 1000);
    return op;
  }
  return { center, sessions, request, register, origin: 'http://127.0.0.1:' + app.server.address().port + '/api/v1/transfers' };
}

test('elapsed time includes the queue, pause and processing and freezes even while cancellation drains', t => {
  let clock = 1234.5;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(Date, 'now', () => 3_000_000 - clock);
  const center = new TransferCenter('/unused');
  for (const state of ['succeeded', 'failed', 'cancelled']) {
    const op = { id: state, kind: 'core.install', instanceId: 'A', controller: new AbortController(),
      createdAtMs: Date.now(), state: 'running', cancellable: true, progress: {} };
    center.register(op);
    const task = transferFor(op.controller.signal);
    const view = () => center.list()[0];
    task.status = 'waiting';
    clock += 321.25;
    assert.equal(view().elapsedMs, 321);
    center.control(op.id, 'pause');
    clock += 1500;
    assert.equal(view().elapsedMs, 1821);
    center.control(op.id, 'resume');
    task.status = 'downloading';
    task.measure(800, 1000); // An offset alone proves no measured traffic.
    assert.ok(!Object.hasOwn(view(), 'receivedBytes'));
    task.recordReceived(37);
    clock += 400;
    assert.equal(view().receivedBytes, 37);
    const [live] = center.liveDownloads();
    for (const snapshot of [live, task.view(), op.progress]) {
      assert.ok(!Object.hasOwn(snapshot, 'receivedBytes') && !Object.hasOwn(snapshot, 'elapsedMs'));
    }
    task.status = 'processing';
    clock += 700;
    op.state = state;
    if (state === 'cancelled') {
      op.controller.abort();
      clock += 1234;
      assert.equal(view().elapsedMs, 2921);
    }
    center.finish(op);
    clock += 5000;
    task.recordReceived(12);
    assert.equal(view().elapsedMs, 2921);
    assert.equal(view().receivedBytes, 37);
  }
});

test('only file chunks read by the owner count, even if one read needs many grants or the download is cancelled', async t => {
  const { center, request, register } = await setup(t);
  const op = register('private', 'A', 'components.install');
  const task = transferFor(op.controller.signal);
  const grant = t.mock.method(center.bandwidth, 'take', (owner, n) => {
    assert.equal(owner, task);
    return Math.min(n, 3);
  });
  const bytes = Buffer.alloc(71);
  const gate = Promise.withResolvers();
  const transfer = downloadWithRetries('https://cdn.modrinth.com/test', {
    signal: op.controller.signal, dest: join(center.store.root, 'pacing'), size: 100,
    allowedHosts: ['cdn.modrinth.com'], resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async () => ({ status: 200, headers: {}, stream: (async function* () {
      yield bytes;
      gate.resolve();
      await new Promise(resolve => op.controller.signal.addEventListener('abort', resolve, { once: true }));
      yield Buffer.alloc(29);
    })() }),
  });
  try {
    await Promise.race([gate.promise, transfer.then(() => assert.fail('expected a pending GET'))]);
    assert.equal(grant.mock.callCount(), 24);
    assert.equal(task.bytes, bytes.length);
    assert.equal((await request('operator')).body.items[0].receivedBytes, bytes.length);
    assert.deepEqual((await request('reader')).body.items, []);
    assert.deepEqual((await request('owner')).body.items, []);
    assert.deepEqual((await request('limited')).body.items, []);
    const [live] = center.liveDownloads();
    assert.ok(!Object.hasOwn(live, 'receivedBytes') && !Object.hasOwn(live, 'elapsedMs'));
  } finally {
    op.controller.abort();
    await assert.rejects(transfer, { code: 'CANCELED' });
    op.state = 'cancelled';
    center.finish(op);
  }
  assert.equal((await request('operator')).body.items[0].receivedBytes, bytes.length);
});

test('only the visible full transfer exposes its pause receipt, without a source, file or validator', async t => {
  const { request, register, center } = await setup(t);
  await center.configure({ parallelism: 1 });
  const op = register('private', 'A', 'components.install');
  const ready = Promise.withResolvers();
  const download = downloadWithRetries('https://cdn.modrinth.com/private-file?token=secret-456', {
    signal: op.controller.signal, dest: join(center.store.root, 'synthetic.jar'),
    adaptive: true, size: 8 * 1024 ** 2, hashes: { sha256: 'a'.repeat(64) },
    allowedHosts: ['cdn.modrinth.com'], resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async (_, { signal }) => ({ status: 200, headers: { etag: '"private-tag"' },
      stream: (async function* () {
        yield Buffer.alloc(8193);
        ready.resolve();
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      })() }),
  });
  const stopped = assert.rejects(download, { code: 'CANCELED' });
  try {
    await Promise.race([ready.promise, download]);
    assert.equal((await request('owner', '/private/pause')).status, 404);
    assert.deepEqual((await request('operator', '/private/pause')).body, { ok: true });
    for (let i = 0; i < 200 && center.list()[0].pauseCheckpoint?.state === 'saving'; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const row = (await request('operator')).body.items[0];
    assert.deepEqual(row.pauseCheckpoint, { state: 'saved', bytes: 8193 });
    assert.doesNotMatch(JSON.stringify(row), /private-file|private-tag|private-path|secret-456|https|modrinth|synthetic/);
    assert.deepEqual([...center.liveDownloads()], [{ state: 'paused' }]);
    for (const role of ['owner', 'reader', 'limited']) assert.deepEqual((await request(role)).body.items, []);
    assert.equal((await request('noRead')).status, 403);
  } finally {
    op.controller.abort();
    await stopped;
  }
  assert.equal(Object.hasOwn((await request('operator')).body.items[0], 'pauseCheckpoint'), false);
});

test('live lanes: only global admins configure, scoped views see just their verified range counts', async t => {
  const { center, request, register } = await setup(t);
  const op = register('private', 'A', 'components.install');
  const size = 36 * 1024 ** 2;
  const streams = [];
  const download = downloadWithRetries('https://cdn.modrinth.com/private-file?token=never-expose', {
    signal: op.controller.signal, dest: join(center.store.root, 'synthetic.jar'),
    size, adaptive: true, hashes: { sha512: 'a'.repeat(128) },
    allowedHosts: ['cdn.modrinth.com'], resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async (_, { headers }) => {
      const stream = new PassThrough();
      streams.push(stream);
      return { status: 206, headers: { 'content-range': headers.range.replace('=', ' ') + '/' + size,
        etag: '"private-tag"' }, stream };
    },
  });
  const stopped = assert.rejects(download, { code: 'CANCELED' });
  try {
    for (let i = 0; i < 200 && streams.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const admin = (await request('owner')).body;
    assert.equal(admin.canAdjustParallelism, true);
    assert.deepEqual(admin.items, []);
    const scoped = async () => (await request('operator')).body;
    const original = await scoped();
    assert.ok(!Object.hasOwn(original, 'canAdjustParallelism'));
    assert.deepEqual(original.items[0].liveParallelism, { target: 2, pending: 2 });
    assert.equal((await request('operator', '/preferences', { parallelism: 4 })).status, 403);
    assert.equal(streams.length, 2);
    assert.deepEqual((await request('owner', '/preferences', { parallelism: 4 })).body, { parallelism: 4, limitKiBps: 0 });
    const expanded = (await scoped()).items[0];
    assert.equal(expanded.connections, 4);
    assert.deepEqual(expanded.liveParallelism, { target: 4, pending: 0 });
    assert.equal(streams.length, 4);
    assert.doesNotMatch(JSON.stringify(expanded), /private-file|private-tag|never-expose|https|modrinth|synthetic/);
    assert.ok(!Object.hasOwn([...center.liveDownloads()][0], 'liveParallelism'));
    assert.deepEqual((await request('limited')).body.items, []);
    await request('owner', '/preferences', { parallelism: 1 });
    assert.deepEqual((await scoped()).items[0].liveParallelism, { target: 1, pending: 0 });
  } finally {
    op.controller.abort();
    await stopped;
  }
  assert.ok(streams.every(stream => stream.destroyed));
  assert.ok(!Object.hasOwn(center.list()[0], 'liveParallelism'));
  await request('owner', '/preferences', { parallelism: 4 });
  assert.equal(streams.length, 4);
});

test('only a visible transfer can reveal its live cooldown, without the response or source', async t => {
  const { request, register, center } = await setup(t);
  const op = register('private', 'A', 'components.install');
  const download = downloadWithRetries('https://cdn.modrinth.com/private-file?token=secret-456', {
    signal: op.controller.signal, dest: join(center.store.root, 'synthetic.jar'),
    allowedHosts: ['cdn.modrinth.com'], resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async () => ({ status: 503, headers: { 'retry-after': '60', 'x-error': 'do-not-show' }, stream: [] }),
  });
  const stopped = assert.rejects(download, { code: 'CANCELED' });
  try {
    for (let i = 0; i < 200 && !center.list()[0].retryInMs; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const row = (await request('operator')).body.items[0];
    assert.equal(row.retryReason, 'unavailable');
    assert.equal(row.receivedBytes, 0);
    assert.ok(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0);
    assert.ok(row.retryInMs > 0 && row.retryInMs <= 60_000);
    assert.doesNotMatch(JSON.stringify(row), /private-file|token|secret-456|https|modrinth|do-not-show|synthetic|until|deadline/);
    for (const role of ['owner', 'limited', 'reader']) assert.deepEqual((await request(role)).body.items, []);
    assert.equal((await request('operator', '/private/pause')).status, 200);
    assert.doesNotMatch(JSON.stringify((await request('operator')).body), /retryReason|retryInMs/);
  } finally {
    op.controller.abort();
    await stopped;
  }
});

test('transfer routes isolate private attempts, instances, global downloads and pause vs commit permissions', async t => {
  const { center, sessions, request, register } = await setup(t);
  const a = register('first', 'A');
  register('second', 'B');
  register('private', 'A', 'components.install');
  register('java', 'A', 'runtime.provision');
  register('global', null, 'runtime.library.install');
  register('removed', 'deleted');
  const reader = await request('reader');
  assert.equal(reader.status, 200);
  assert.deepEqual(reader.body.items.map(i => i.id), ['java', 'first']);
  assert.ok(reader.body.items.every(i => !i.pausable && !i.cancellable && i.instanceName === '服务器 A'));
  assert.ok(reader.body.items.every(i => !Object.hasOwn(i, 'slowRestarts')));
  transferFor(a.controller.signal).slowRestarts = 1;
  assert.doesNotMatch(JSON.stringify(reader.body), /private-path/);
  assert.equal((await request('reader', '/first/pause')).status, 403);
  const op = (await request('operator')).body;
  assert.deepEqual(op.items.map(i => i.id), ['java', 'private', 'first']);
  assert.deepEqual(op.items.map(i => i.slowRestarts), [undefined, undefined, 1]);
  assert.equal(op.items[0].pausable, false);
  assert.equal(op.canConfigure, false);
  assert.equal((await request('operator', '/java/pause')).status, 403);
  assert.equal((await request('operator', '/second/pause')).status, 404);
  assert.equal((await request('owner', '/private/pause')).status, 404);
  assert.equal((await request('operator', '/first/pause')).status, 200);
  assert.equal((await request('operator', '/first/pause')).status, 409);
  assert.equal((await request('operator')).body.items.at(-1).state, 'paused');
  assert.equal((await request('operator', '/first/resume')).status, 200);
  a.committing = true;
  assert.equal((await request('owner', '/first/pause')).status, 409);
  assert.deepEqual((await request('limited')).body.items.map(i => i.id), ['second']);
  assert.ok(!Object.hasOwn((await request('limited')).body.items[0], 'slowRestarts'));
  assert.equal((await request('limited', '/preferences', { parallelism: 4 })).status, 403);
  assert.equal((await request('owner', '/preferences', { parallelism: 8 })).status, 400);
  assert.equal((await request('owner', '/preferences', { parallelism: 4, url: 'untrusted' })).status, 400);
  assert.equal((await request('owner', '/preferences', { parallelism: 4 })).status, 200);
  const admin = (await request('owner')).body;
  assert.equal(admin.parallelism, 4);
  assert.equal(admin.canConfigure, true);
  assert.equal(admin.canControlQueue, true);
  assert.equal(reader.body.canControlQueue, false);
  assert.equal(admin.limitKiBps, 0);
  assert.equal((await request('reader', '/pause-all')).status, 403);
  assert.equal((await request('limited', '/preferences', { limitKiBps: 12 })).status, 403);
  assert.equal((await request('operator', '/preferences', { limitKiBps: 120 })).status, 403);
  assert.equal((await request('owner', '/preferences', { limitKiBps: 12.5 })).status, 400);
  assert.deepEqual((await request('owner', '/preferences', { limitKiBps: 777 })).body, { parallelism: 4, limitKiBps: 777 });
  assert.equal((await request('reader')).body.limitKiBps, 777);

  // The legacy rate remains the normal preference. Never reveal game
  // activity, even indirectly via an effective cap, to scoped/non-admin users.
  const initial = (await request('owner')).body;
  assert.equal(initial.gameLimitKiBps, 0);
  assert.equal(initial.effectiveLimitKiBps, 777);
  assert.equal(initial.limitReason, 'disabled');
  for (const key of ['gameActive', 'limitReason', 'effectiveLimitKiBps', 'canAdjustParallelism', 'liveParallelism']) {
    assert.equal((await request('owner', '/preferences', { [key]: 1 })).status, 400);
  }
  assert.equal((await request('owner', '/preferences', { gameLimitKiBps: '12' })).status, 400);
  const cap = { gameLimitKiBps: 256 };
  const saved = await request('owner', '/preferences', cap);
  assert.deepEqual(saved.body, { parallelism: 4, limitKiBps: 777, ...cap, effectiveLimitKiBps: 777, limitReason: 'idle' });
  center.setGameActive(true);
  const live = (await request('owner')).body;
  assert.equal(live.effectiveLimitKiBps, 256);
  assert.equal(live.limitReason, 'game');
  for (const role of ['reader', 'operator', 'limited', 'viewer', 'globalOperator']) {
    assert.equal((await request(role, '/preferences', cap)).status, 403);
    const { items, ...publicView } = (await request(role)).body;
    assert.deepEqual(publicView, { canConfigure: false, canControlQueue: sessions[role].scopes.includes('operate'),
      resumable: true, parallelism: 4, limitKiBps: 777 });
  }
  assert.deepEqual((await request('owner', '/preferences', { parallelism: 2 })).body, { parallelism: 2, limitKiBps: 777 });
  assert.equal((await request('owner')).body.gameLimitKiBps, 256);
  assert.equal(center.bandwidth.limitKiBps, 256);

  // Committing A and admin-only Java are ineligible. The scoped operator
  // owns the private attempt, which is still invisible to the global owner.
  assert.equal((await request('operator', '/pause-all')).body.changed, 1);
  assert.equal((await request('operator')).body.items.find(i => i.id === 'private').batchPaused, true);
  assert.equal((await request('limited', '/second/pause')).status, 200);
  assert.equal((await request('owner', '/pause-all')).body.changed, 2);
  assert.equal((await request('owner', '/pause-all')).body.changed, 0);
  assert.equal((await request('limited', '/resume-all')).body.changed, 0);
  assert.equal((await request('owner', '/resume-all')).body.changed, 2);
  assert.equal((await request('limited')).body.items[0].state, 'paused');
  assert.equal((await request('operator', '/resume-all')).body.changed, 1);
  assert.equal((await request('limited', '/second/resume')).status, 200);
  assert.equal((await request('limited', '/pause-all')).body.changed, 1);
  const other = (await request('owner')).body;
  assert.equal(other.items.find(i => i.id === 'second').batchPaused, false);
  assert.doesNotMatch(JSON.stringify(other), /batchSession|sessionId|limited|private/);
  assert.equal((await request('owner', '/resume-all')).body.changed, 0);
  delete sessions.limited;
  assert.equal((await request('limited', '/resume-all')).status, 401);
  assert.equal((await request('owner', '/second/resume')).status, 200);

  // The rate was committed, but the caller lost global access before
  // receiving a response. Do not include the live cap in that response.
  const original = center.store.write.bind(center.store);
  const owner = sessions.owner;
  center.store.write = async (...args) => {
    await original(...args);
    sessions.owner = { ...owner, instanceIds: ['A'] };
  };
  const expired = await request('owner', '/preferences', { gameLimitKiBps: 128 });
  assert.equal(expired.status, 403);
  assert.doesNotMatch(JSON.stringify(expired.body), /effectiveLimitKiBps|gameLimitKiBps|limitReason/);
  assert.equal(center.bandwidth.limitKiBps, 128);
  sessions.owner = owner;

  // Revoke during asynchronous persistence, before the atomic rename.
  center.store.write = (name, value, authorize) => original(name, value, () => {
    delete sessions.owner;
    authorize();
  });
  assert.equal((await request('owner', '/preferences', { limitKiBps: 0, gameLimitKiBps: 1 })).status, 401);
  assert.equal(center.limitKiBps, 777);
  assert.equal(center.bandwidth.limitKiBps, 128);
  assert.deepEqual(await center.store.read('preferences.json'), { parallelism: 2, limitKiBps: 777, gameLimitKiBps: 128 });
  assert.deepEqual(admin.items.map(i => i.id), ['global', 'java', 'second', 'first']);
});

test('daily cap, server time and effective policy are global-admin only, including before and after publication', async t => {
  const { center, sessions, request } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 10, 22, 10).getTime() });
  const dailyLimit = { start: '22:10', end: '06:00', limitKiBps: 333 };
  const update = body => request('owner', '/preferences', body);
  const initial = (await request('owner')).body;
  assert.equal(initial.dailyLimit, null);
  assert.equal(initial.dailyLimitActive, false);
  assert.equal(initial.serverTime, '22:10');
  assert.ok(initial.serverTimeZone);
  for (const key of ['serverTime', 'serverTimeZone', 'dailyLimitActive']) {
    assert.equal((await update({ dailyLimit, [key]: true })).status, 400);
  }
  assert.equal((await update({ dailyLimit: { ...dailyLimit, end: dailyLimit.start } })).status, 400);
  const applied = await update({ dailyLimit, gameLimitKiBps: 512, limitKiBps: 1024 });
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.body, { parallelism: 2, limitKiBps: 1024, gameLimitKiBps: 512,
    dailyLimit, dailyLimitActive: true, serverTime: '22:10', serverTimeZone: initial.serverTimeZone,
    effectiveLimitKiBps: 333, limitReason: 'daily' });
  const hidden = /dailyLimit|serverTime|effectiveLimitKiBps|gameLimitKiBps|limitReason/;
  const owner = sessions.owner;
  const list = center.list.bind(center);
  center.list = (...args) => {
    sessions.owner = { ...owner, instanceIds: ['A'] };
    return list(...args);
  };
  const narrowed = await request('owner');
  assert.equal(narrowed.status, 403);
  assert.doesNotMatch(JSON.stringify(narrowed.body), hidden);
  center.list = list;
  sessions.owner = owner;
  for (const role of ['reader', 'noRead', 'operator', 'limited', 'viewer', 'globalOperator']) {
    const list = await request(role);
    assert.equal(list.status, role === 'noRead' ? 403 : 200);
    assert.doesNotMatch(JSON.stringify(list.body), hidden);
    assert.equal((await request(role, '/preferences', { dailyLimit: null })).status, 403);
  }
  assert.deepEqual((await update({ parallelism: 1 })).body, { parallelism: 1, limitKiBps: 1024 });
  assert.deepEqual((await request('owner')).body.dailyLimit, dailyLimit);
  assert.equal((await request('owner', '/pack-cache', { enabled: true })).status, 200);
  const read = () => center.store.read('preferences.json');
  const stored = { parallelism: 1, limitKiBps: 1024, gameLimitKiBps: 512, packReuse: true, dailyLimit };
  assert.deepEqual(await read(), stored);
  center.closing = true;
  assert.equal((await update({ dailyLimit: null })).status, 409);
  center.closing = false;
  const write = center.store.write.bind(center.store);
  center.store.write = (name, value, authorize) => write(name, value, () => {
    delete sessions.owner;
    authorize();
  });
  const revoked = await update({ dailyLimit: null });
  assert.equal(revoked.status, 401);
  assert.doesNotMatch(JSON.stringify(revoked.body), hidden);
  assert.deepEqual(await read(), stored);
  assert.equal(center.bandwidth.limitKiBps, 333);
  sessions.owner = owner;
  center.store.write = async (...args) => {
    await write(...args);
    sessions.owner = { ...owner, instanceIds: ['A'] };
  };
  const scoped = await update({ dailyLimit: null });
  assert.equal(scoped.status, 403);
  assert.doesNotMatch(JSON.stringify(scoped.body), hidden);
  assert.equal(center.bandwidth.limitKiBps, 1024);
  assert.equal(Object.hasOwn(await read(), 'dailyLimit'), false);
  assert.equal((await read()).packReuse, true);
});

async function historyFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-history-'));
  const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
  const admin = generateToken(), limited = generateToken(), reader = generateToken();
  const instanceId = randomUUID();
  const origin = 'https://paired.example';
  let current;
  async function close() {
    if (!current) return;
    const { operations, server, db } = current;
    current = null;
    await Promise.all(operations.beginShutdown().map(op => op.done));
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
  t.after(async () => { await close(); await rm(root, { recursive: true, force: true }); });
  async function open(token = admin) {
    await close();
    const db = openDatabase(join(root, 'data.sqlite'), migrations);
    const instances = new InstanceRepository(db);
    if (!instances.get(instanceId)) instances.insert({ id: instanceId, name: 'original-name', mcVersion: '1.21.4',
      core: 'paper', rootDir: join(root, instanceId), state: 'stopped', createdAtMs: 1, updatedAtMs: 1 });
    const tokenStore = new SessionStore({ db, staticToken: [{ token }, { token: limited, instanceIds: [instanceId] },
      { token: reader, scopes: ['read', 'admin'] }] });
    const bus = new EventBus();
    const transfers = new TransferCenter(root);
    await transfers.initialize();
    const operations = new OperationService({ db, bus, transfers, ownsLocalAttempt: tokenStore.staticStore.canMaintain });
    const marketplaceAttempts = new MarketplaceAttempts({ db, instances, operations });
    const { server } = createApp({ config: { dataDir: root, remoteEnabled: true, remoteOrigins: [origin],
      limits: { authFailuresPerMinute: 100 } }, services: { instances, operations, marketplaceAttempts }, tokenStore, bus });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    async function request(path = '/history', method = 'GET', body, bearer = token, headers) {
      const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/transfers' + path, {
        method, headers: { ...(bearer && { authorization: 'Bearer ' + bearer }), 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      assert.equal(res.headers.get('cache-control'), 'no-store');
      return { status: res.status, body: await res.json() };
    }
    async function history(action) {
      const result = action === 'clear' ? await request('/history/clear', 'POST', {})
        : action === undefined ? await request() : await request('/history', 'PUT', { enabled: action });
      assert.equal(result.status, 200);
      return result.body;
    }
    function start(run, kind = 'core.install', target = instanceId) {
      const op = operations.create({ kind, instanceId: target });
      return operations.start(op, ctx => run(transferFor(ctx.signal), ctx));
    }
    current = { root, db, instances, instanceId, server, operations, transfers, marketplaceAttempts, tokenStore,
      admin: token, limited, reader, origin, request, history, start, open };
    return current;
  }
  return open();
}

test('history is opt-in, projects measured receipts on restart and never seeds the current list', async t => {
  const f = await historyFixture(t);
  const before = f.start(task => task.recordReceived(10));
  await before.done;
  assert.deepEqual(await f.history(), { enabled: false, items: [] });
  const list = (await f.request('')).body;
  assert.equal(list.canManageHistory, true);
  assert.equal(list.items.length, 1);
  assert.ok(!('history' in list) && !('enabled' in list));
  const gate = Promise.withResolvers();
  const inProgress = f.start(async (task, ctx) => {
    task.label = 'private-file.jar';
    ctx.progress({ phase: 'download', path: '/private/path' });
    await gate.promise;
    task.recordReceived(27);
    task.resumedBytes = 20;
    throw new Error('private network details');
  });
  assert.deepEqual(await f.history(true), { enabled: true, items: [] });
  gate.resolve();
  await inProgress.done;
  assert.equal(inProgress.state, 'failed');
  const local = f.start(() => {}, 'components.install');
  const other = f.start(() => {}, 'storage.snapshot');
  const unknown = f.start(task => task.measure(240, 300));
  await Promise.all([local.done, other.done, unknown.done]);
  const saved = await f.history(true);
  assert.deepEqual(saved.items.map(row => row.id), [unknown.id, inProgress.id]);
  assert.ok(!('receivedBytes' in saved.items[0]) && !('resumedBytes' in saved.items[0]));
  const row = saved.items[1];
  assert.deepEqual(row, { id: inProgress.id, kind: inProgress.kind, state: 'failed',
    createdAtMs: inProgress.createdAtMs, updatedAtMs: row.updatedAtMs,
    instanceId: f.instanceId, instanceName: 'original-name', elapsedMs: row.elapsedMs, receivedBytes: 27, resumedBytes: 20 });
  assert.ok(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0 && Number.isSafeInteger(row.updatedAtMs));
  assert.equal(row.elapsedMs, f.transfers.list().find(task => task.id === row.id).elapsedMs);
  const index = JSON.stringify(f.db.prepare('SELECT * FROM transfer_history').all());
  assert.doesNotMatch(index, /private|original-name/);
  assert.ok(!index.includes(f.admin) && !index.includes(f.root));
  const reopened = await f.open();
  assert.deepEqual(await reopened.history(), saved);
  assert.deepEqual((await reopened.request('')).body.items, []);
  reopened.db.prepare('UPDATE instance SET name=? WHERE id=?').run('renamed', f.instanceId);
  assert.equal((await reopened.history()).items[0].instanceName, 'renamed');
  reopened.db.exec('UPDATE instance SET deleted_at_ms=1');
  assert.deepEqual(await reopened.history(), { enabled: true, items: [] });
});

test('history returns only revalidated library choices and labels, including reuse and an interrupted download', async t => {
  const bytes = Buffer.from('synthetic core');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let cacheRoot;
  t.after(async () => { if (cacheRoot) await removeCached(cacheRoot, sha256); });
  const f = await historyFixture(t);
  cacheRoot = join(f.root, 'cache', 'artifacts');
  await f.history(true);
  const key = 'a'.repeat(64);
  const plan = { key, source: 'mojang', gameVersion: '1.21.4', build: '1.21.4',
    artifact: { source: 'mojang', fileName: 'private-file.jar', url: 'https://piston-data.mojang.com/private?token=test',
      size: bytes.length, hashes: { sha256 } } };
  let gets = 0;
  const download = () => f.start((task, { signal, beginCommit }) => saveCoreLibraryDownload(plan, {
    cacheRoot, downloadsRoot: join(f.root, 'downloads'), signal, beginCommit,
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async () => {
      gets++;
      return { status: 200, headers: {}, stream: (async function* () { yield bytes; })() };
    },
  }), 'core.library.download', null);
  const first = download();
  await first.done;
  const second = download();
  await second.done;
  assert.equal(first.state, 'succeeded');
  assert.equal(second.state, 'succeeded');
  assert.equal(gets, 1);
  const java = new JavaProvisioner({ operations: f.operations, javaInstaller: { root: f.root },
    platform: 'darwin', architecture: 'arm64' });
  const build = { major: 21, architecture: 'arm64', version: '21.0.6+7-LTS', sha256, fileName: 'private-file' };
  java.libraryPlan = async () => build;
  java.findInstalled = () => null;
  java.downloadAsset = async () => { throw Error('private network failure'); };
  const jdk = java.startLibrary({ major: 21, architecture: 'arm64', confirm: true, expectedSha256: sha256 });
  await jdk.done;
  assert.equal(jdk.state, 'failed');
  for (const invalid of [{ ...plan, build: 'other' }, { ...plan, source: 'private' }, { ...plan, gameVersion: 'private' }]) {
    await f.start(task => {
      task.label = 'Mojang 原版 1.21.4';
      task.noteLibrary(invalid);
    }, 'core.library.download', null).done;
  }
  const index = JSON.stringify(f.db.prepare('SELECT * FROM transfer_history').all());
  assert.doesNotMatch(index, /private|token|https:|Temurin|Mojang 原版/);
  const restarted = await f.open();
  const { items } = await restarted.history();
  const core = { source: 'mojang', gameVersion: '1.21.4', build: '1.21.4' };
  assert.deepEqual(items.slice(3).map(row => row.selection), [
    { major: 21, architecture: 'arm64', version: '21.0.6+7-LTS' }, core, core,
  ]);
  assert.ok(items.slice(0, 3).every(row => !Object.hasOwn(row, 'selection')));
  assert.doesNotMatch(JSON.stringify(items), /private|https:|binding|fingerprint|fileName|sha256|cacheKey/);
  assert.equal(gets, 1);
  assert.deepEqual(items.map(row => row.label), [undefined, undefined, undefined, 'Temurin 21.0.6+7-LTS',
    'Mojang 原版 1.21.4', 'Mojang 原版 1.21.4']);
  assert.ok(items.every(row => row.instanceId === null && row.instanceName === null));
  assert.deepEqual(items.slice(3).map(row => row.receivedBytes), [undefined, 0, bytes.length]);
  restarted.db.prepare("UPDATE transfer_history SET library_json=replace(library_json,'1.21.4','1.21.5') WHERE operation_id=?").run(first.id);
  restarted.db.prepare('UPDATE transfer_history SET received_bytes=123 WHERE operation_id=?').run(second.id);
  restarted.db.prepare("UPDATE operation SET kind='private' WHERE id=?").run(jdk.id);
  assert.deepEqual((await restarted.history()).items, items.slice(0, 3));
  await restarted.history('clear');
  assert.deepEqual(await readFile(join(f.root, 'cache', 'artifacts', sha256, 'blob')), bytes);
});

test('library choices stay out of live rows, instance work, unsupported sources and unbound receipts', async t => {
  const f = await historyFixture(t);
  await f.history(true);
  const core = { source: 'paper', gameVersion: '1.21.4', build: '232' };
  const java = { major: 21, architecture: 'arm64', version: '21.0.6+7-LTS' };
  const add = (kind, choice, instanceId = null) => f.start(task => {
    task.label = 'Paper 1.21.4 · 构建 232';
    task.noteLibrary(choice);
  }, kind, instanceId).done;
  await add('core.library.download', { ...core, source: 'purpur' });
  await add('runtime.library.install', { ...java, major: 17 });
  await add('runtime.library.install', { ...java, architecture: 'other' });
  await add('core.install', core, f.instanceId);
  await add('runtime.provision', java, f.instanceId);
  await add('core.library.download', core);
  await add('core.library.download', { ...core, source: 'folia', build: '6' });
  const { items } = await f.history();
  assert.equal(items.length, 7);
  assert.deepEqual(items.slice(0, 2).map(row => row.selection), [{ ...core, source: 'folia', build: '6' }, core]);
  assert.ok(items.slice(2).every(row => !('selection' in row) && !('label' in row)));
  assert.ok((await f.request('')).body.items.every(row => !('selection' in row)));

  // Keep the outer checksum valid but feed the writer an unbound library
  // and a selection copied from another operation. Neither is a lookup hint.
  const saved = f.db.prepare('SELECT library_json FROM transfer_history WHERE operation_id=?').get(items[1].id);
  for (const library of [core, JSON.parse(saved.library_json)]) {
    const inject = t.mock.method(f.transfers, 'takeHistoryReceipt', () => ({ elapsedMs: 1, library }));
    try { await add('core.library.download', core); }
    finally { inject.mock.restore(); }
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM transfer_history').get().n, 9);
  assert.deepEqual((await f.history()).items, items);
});

test('history read, opt-in and clear require the same direct unrestricted static admin at commit', async t => {
  const f = await historyFixture(t);
  await f.history(true);
  const op = f.start(task => task.recordReceived(11));
  await op.done;
  const { code } = f.tokenStore.createPairingCode({ scopes: ALL_SCOPES });
  const pair = f.tokenStore.redeem({ code, clientName: 'static-local' });
  for (const [token, headers] of [[f.reader], [f.limited], [pair.token], [f.admin, { origin: f.origin }],
    [f.admin, { via: 'relay' }], [f.admin, { 'x-forwarded-for': '127.0.0.1' }]]) {
    const list = await f.request('', 'GET', undefined, token, headers);
    assert.equal(list.status, 200);
    assert.ok(!('canManageHistory' in list.body));
    for (const [url, method, body] of [['/history', 'GET'], ['/history', 'PUT', { enabled: false }], ['/history/clear', 'POST', {}]]) {
      const denied = await f.request(url, method, body, token, headers);
      assert.equal(denied.status, 403);
      assert.ok(!JSON.stringify(denied.body).includes(op.id));
    }
  }
  assert.equal((await f.request('/history', 'GET', undefined, null)).status, 401);
  for (const [path, method, value, status = 400] of [
    ['/history?state=x', 'GET'], ['/history/', 'GET'], ['/history/clear/', 'POST', {}],
    ['/history', 'PUT', {}], ['/history', 'PUT', { enabled: 1 }], ['/history', 'PUT', { enabled: false, extra: true }],
    ['/history', 'PUT', { enabled: 'x'.repeat(512) }, 413], ['/history', 'POST', {}, 405],
    ['/history/clear', 'POST'], ['/history/clear', 'POST', { enabled: false }], ['/history/clear', 'PUT', {}, 405],
  ]) assert.equal((await f.request(path, method, value)).status, status, path);
  assert.equal((await f.request('/history/clear', 'POST', {}, f.admin, { 'content-type': 'text/plain' })).status, 400);
  const verify = f.tokenStore.verify.bind(f.tokenStore);
  for (const substitute of [null, verify('Bearer ' + f.limited), verify('Bearer ' + pair.token)]) {
    let checks = 0;
    f.tokenStore.verify = header => ++checks === 1 ? verify(header) : substitute;
    try {
      const res = await f.request('/history', 'PUT', { enabled: false });
      assert.equal(res.status, substitute ? 403 : 401);
      assert.equal(checks, 2);
    } finally { f.tokenStore.verify = verify; }
  }
  assert.equal((await f.history()).items[0].id, op.id);
  const permission = t.mock.method(f.operations, 'downloadHistory', () => assert.fail('unexpected history read'));
  assert.equal((await f.request('')).status, 200);
  assert.equal(permission.mock.callCount(), 0);
  permission.mock.restore();
  f.operations.transferHistory = null;
  assert.ok(!('canManageHistory' in (await f.request('')).body));
  assert.equal((await f.request()).status, 403);
});

test('history respects private marketplace ownership on restart and the resulting import instance', async t => {
  const f = await historyFixture(t);
  await f.history(true);
  const { code } = f.tokenStore.createPairingCode({ scopes: ALL_SCOPES });
  const paired = f.tokenStore.redeem({ code });
  async function submit(token, pack = false) {
    const session = f.tokenStore.verify('Bearer ' + token);
    const { operation } = f.marketplaceAttempts.submit({ key: randomUUID(), session,
      kind: pack ? 'import.commit' : 'components.install', instanceId: pack ? null : f.instanceId,
      body: { name: 'private-component' }, run: async () => ({ instanceId: f.instanceId }) });
    await f.operations.whenSettled(operation.id);
    return operation.id;
  }
  const owned = await submit(f.admin);
  await submit(paired.token);
  const imported = await submit(f.admin, true);
  const saved = await f.history();
  assert.deepEqual(saved.items.map(row => row.id), [imported, owned]);
  assert.ok(saved.items.every(row => row.instanceId === f.instanceId && row.instanceName === 'original-name'));
  const index = f.db.prepare('SELECT * FROM transfer_history').all();
  assert.equal(index.length, 2);
  assert.doesNotMatch(JSON.stringify(index), /private-component|sid_/);
  const fresh = await f.open();
  assert.deepEqual(await fresh.history(), saved);
  const rotated = await f.open(generateToken());
  assert.deepEqual((await rotated.history()).items, []);
  const owner = rotated.tokenStore.verify('Bearer ' + rotated.admin);
  rotated.db.prepare('UPDATE marketplace_install_attempt SET session_id=? WHERE operation_id=?').run(owner.sessionId, owned);
  assert.deepEqual((await rotated.history()).items, []);
  const original = await f.open();
  original.db.prepare('DELETE FROM marketplace_install_attempt WHERE operation_id=?').run(owned);
  assert.deepEqual((await original.history()).items.map(row => row.id), [imported]);
  original.db.exec('UPDATE instance SET deleted_at_ms=2');
  assert.deepEqual((await original.history()).items, []);
});

test('history caps by completion order and clear or disable never affects files, operations or session rows', async t => {
  const f = await historyFixture(t);
  await f.history(true);
  const gate = Promise.withResolvers();
  const slow = f.start(async task => { await gate.promise; task.recordReceived(8); });
  const jobs = Array.from({ length: 55 }, (_, i) => f.start(task => task.recordReceived(i)));
  await Promise.all(jobs.map(job => job.done));
  gate.resolve();
  await slow.done;
  const expected = [slow.id, ...jobs.slice(-49).reverse().map(op => op.id)];
  assert.deepEqual((await f.history()).items.map(row => row.id), expected);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM transfer_history').get().n, 50);
  const current = f.transfers.list();
  assert.equal(current.length, 50);
  const part = join(f.transfers.store.root, 'e'.repeat(64) + '.part');
  await writeFile(part, 'unchanged');
  await f.transfers.configure({ parallelism: 1, limitKiBps: 384 });
  assert.deepEqual(await f.history('clear'), { enabled: true, items: [] });
  assert.deepEqual(f.transfers.list(), current);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operation').get().n, 56);
  await f.start(task => task.recordReceived(1)).done;
  assert.equal((await f.history()).items.length, 1);
  assert.deepEqual(await f.history(false), { enabled: false, items: [] });
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM transfer_history').get().n, 0);
  assert.equal(await readFile(part, 'utf8'), 'unchanged');
  const restarted = await f.open();
  assert.deepEqual(await restarted.history(), { enabled: false, items: [] });
  assert.equal(restarted.transfers.limitKiBps, 384);
  assert.deepEqual(await restarted.history(true), { enabled: true, items: [] });
});

test('the list, stored operation and history share the first terminal time and traffic even after late cleanup', async t => {
  const f = await historyFixture(t);
  await f.history(true);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const state of ['succeeded', 'failed', 'cancelled']) {
    const gate = Promise.withResolvers();
    const job = f.start(async (task, { progress }) => {
      task.recordReceived(921);
      progress({ phase: 'download', bytes: 4096 });
      await gate.promise;
      if (state === 'failed') throw Error('fixture');
      if (state === 'cancelled') task.recordReceived(40);
    }, 'core.library.download', null);
    await Promise.resolve();
    assert.equal(job.updatedAtMs, now);
    now += 204;
    const end = now;
    const check = async () => {
      const live = (await f.request('')).body.items[0];
      const saved = (await f.history()).items[0];
      for (const row of [live, saved]) {
        assert.deepEqual([row.id, row.state, row.updatedAtMs, row.receivedBytes], [job.id, state, end, 921]);
      }
      assert.equal(saved.elapsedMs, live.elapsedMs);
      assert.equal(f.operations.get(job.id).updatedAtMs, end);
      assert.equal(f.db.prepare('SELECT updated_at_ms FROM operation WHERE id=?').get(job.id).updated_at_ms, end);
    };
    try {
      if (state === 'cancelled') {
        assert.equal(f.operations.cancel(job.id).updatedAtMs, end);
        await check();
        now += 5000;
      }
    } finally { gate.resolve(); await job.done; }
    await check();
  }
});

test('a draining cancellation cannot reappear after clear, disable, re-enable or shutdown', async t => {
  const f = await historyFixture(t);
  for (const mode of ['off', 'disable', 'clear', 'shutdown']) {
    const gate = Promise.withResolvers();
    await f.history(mode !== 'off');
    const job = f.start(async task => {
      task.recordReceived(14);
      await gate.promise;
      task.recordReceived(28);
    });
    await Promise.resolve();
    if (mode === 'shutdown') f.operations.beginShutdown();
    else f.operations.cancel(job.id);
    try {
      if (mode === 'disable' || mode === 'clear') {
        const { items } = await f.history();
        assert.equal(items[0].state, 'cancelled');
        assert.equal(items[0].receivedBytes, 14);
        await f.history(mode === 'disable' ? false : 'clear');
      }
      if (mode !== 'shutdown') assert.deepEqual(await f.history(true), { enabled: true, items: [] });
    } finally { gate.resolve(); await job.done; }
    if (mode !== 'shutdown') assert.deepEqual((await f.history()).items, []);
    else {
      const reopened = await f.open();
      const { items } = await reopened.history();
      assert.deepEqual(items.map(row => [row.id, row.state, row.receivedBytes]), [[job.id, 'cancelled', 14]]);
    }
  }
});

test('an optional history write failure neither fails the operation nor queues a stale replay', async t => {
  const f = await historyFixture(t);
  await f.history(true);
  await f.start(task => task.recordReceived(1)).done;
  f.db.exec("CREATE TRIGGER history_fault BEFORE INSERT ON transfer_history BEGIN SELECT RAISE(ABORT,'private error'); END");
  const op = f.start(task => task.recordReceived(9));
  await op.done;
  assert.equal(op.state, 'succeeded');
  assert.equal(f.db.prepare('SELECT state FROM operation WHERE id=?').get(op.id).state, 'succeeded');
  assert.equal(f.transfers.list()[0].id, op.id);
  assert.equal((await f.history()).items.length, 1);
  f.db.exec('DROP TRIGGER history_fault; PRAGMA query_only=ON');
  try {
    const failure = await f.request('/history', 'PUT', { enabled: false });
    assert.equal(failure.status, 503);
    assert.equal(failure.body.error.code, 'TRANSFER_HISTORY_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(failure.body), /private|sqlite|readonly/i);
    assert.equal((await f.history()).items.length, 1);
  } finally { f.db.exec('PRAGMA query_only=OFF'); }
  await f.history(false);
  const reopened = await f.open();
  assert.deepEqual(await reopened.history(true), { enabled: true, items: [] });
});

test('upgrading a previous data root never backfills old operations or revives orphan receipts', async t => {
  const f = await historyFixture(t);
  f.db.exec('DROP TABLE transfer_history; DROP TABLE transfer_history_setting; DELETE FROM schema_migrations WHERE version=37');
  const old = f.start(task => task.recordReceived(3));
  await old.done;
  const upgraded = await f.open();
  assert.equal(upgraded.operations.get(old.id).state, 'succeeded');
  assert.deepEqual(await upgraded.history(), { enabled: false, items: [] });
  assert.deepEqual(await upgraded.history(true), { enabled: true, items: [] });
  await upgraded.start(task => task.recordReceived(4)).done;
  assert.equal((await upgraded.history()).items.length, 1);
  // Simulate restoring a setting independently of its dependents.
  upgraded.db.exec('PRAGMA foreign_keys=OFF; DELETE FROM transfer_history_setting; PRAGMA foreign_keys=ON');
  assert.equal(upgraded.db.prepare('SELECT count(*) AS n FROM transfer_history').get().n, 1);
  const restarted = await upgraded.open();
  assert.deepEqual(await restarted.history(), { enabled: false, items: [] });
  assert.deepEqual(await restarted.history(true), { enabled: true, items: [] });
  assert.deepEqual(restarted.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('single-file reconnect requires the current lease, live permissions and exact task scope', async t => {
  const { center, sessions, request, origin } = await setup(t);
  const calls = [];
  const item = { id: 'first', kind: 'core.install', instanceId: 'A', state: 'downloading',
    pausable: true, connections: 1, reconnectRevision: 888 };
  const library = { ...item, id: 'library', instanceId: null, kind: 'runtime.library.install' };
  const java = { ...item, id: 'java', kind: 'runtime.provision' };
  const rows = [item, library, java, { ...item, id: 'gone', instanceId: 'deleted' },
    { ...item, id: 'private' }, { ...item, id: 'pack', kind: 'import.commit' },
    { ...item, id: 'several', connections: 2 }, { ...item, id: 'group', files: { total: 2 } },
    { ...item, id: 'paused', state: 'paused' }, { ...item, id: 'busy', fallback: 'limit' }];
  center.list = () => rows.map(row => ({ ...row }));
  center.reconnect = (id, revision) => {
    calls.push({ id, revision });
    const row = rows.find(r => r.id === id);
    delete row.reconnectRevision;
    row.manualRestarts = 1;
  };
  const post = async (id = 'first', role = 'operator', data = { revision: 888 }, suffix = '', headers = {}) => {
    const r = await fetch(origin + '/' + id + '/reconnect' + suffix, { method: 'POST',
      headers: { authorization: 'Bearer ' + role, 'content-type': 'application/json', ...headers },
      body: typeof data === 'string' ? data : JSON.stringify(data) });
    const body = await r.json();
    if (!r.ok) assert.doesNotMatch(JSON.stringify(body), /secret-path|private-url|\b888\b/);
    return { status: r.status, body };
  };
  const offered = async role => (await request(role)).body.items.filter(r => r.reconnectRevision).map(r => r.id);
  assert.deepEqual(await offered('reader'), []);
  assert.deepEqual(await offered('viewer'), []);
  assert.deepEqual(await offered('limited'), []);
  assert.deepEqual(await offered('owner'), ['first', 'library', 'java']);
  assert.deepEqual(await offered('operator'), ['first', 'private']);
  for (const role of ['reader', 'viewer', 'noRead']) assert.equal((await post('first', role)).status, 403);
  for (const [id, role] of [['missing', 'owner'], ['first', 'limited'], ['gone', 'owner'],
    ['private', 'owner'], ['library', 'globalOperator'], ['library', 'limited']]) {
    assert.equal((await post(id, role)).status, 404);
  }
  assert.equal((await post('java')).status, 403);
  for (const id of ['pack', 'several', 'group', 'paused', 'busy']) assert.equal((await post(id)).status, 409);
  assert.equal((await post('first', 'operator', { revision: 887 })).status, 409);
  for (const bad of [{}, { revision: 0 }, { revision: -1 }, { revision: 0.2 }, { revision: '888' },
    { revision: 888, path: 'secret-path' }, { revision: 2 ** 54 }, '{"revision":7,"revision":888}', 'null']) {
    assert.equal((await post('first', 'operator', bad)).status, 400);
  }
  assert.equal((await post('first', 'operator', undefined, '?site=private-url')).status, 400);
  assert.equal((await post('first', 'operator', undefined, '', { 'content-encoding': 'identity' })).status, 400);
  assert.equal((await post('first', 'operator', ' '.repeat(180))).status, 413);
  assert.deepEqual(calls, []);
  // The HTTP handler must fetch a fresh session after reading the body.
  Object.defineProperty(sessions, 'revoked', { configurable: true, get() {
    delete sessions.revoked;
    return sessions.operator;
  } });
  assert.equal((await post('first', 'revoked')).status, 401);
  for (const [name, replacement, status] of [
    ['hidden', sessions.limited, 404], ['readonly', sessions.reader, 403],
  ]) {
    let lookups = 0;
    Object.defineProperty(sessions, name, { get() {
      if (++lookups === 1) return sessions.operator;
      return replacement;
    } });
    const response = await post('first', name);
    assert.equal(response.status, status);
    assert.ok(lookups >= 2);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await post(), { status: 200, body: { ok: true } });
  assert.equal((await post()).status, 409);
  assert.deepEqual(await offered('operator'), ['private']);
  assert.equal((await post('library','owner')).status, 200);
  assert.equal((await post('java','owner')).status, 200);
  assert.deepEqual(calls, ['first','library','java'].map(id => ({ id, revision: 888 })));
});

test('activity sampling shares a single clock and stops on idle or last disconnect', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const center = new TransferCenter('/unused');
  const op = { controller: new AbortController(), kind: 'components.install', instanceId: 'server',
    state: 'running', id: 'changing', progress: { phase: 'download' } };
  const snapshots = [];
  const leave = center.observeDownloads(rows => snapshots.push(rows));
  t.mock.timers.tick(60_000);
  assert.deepEqual(snapshots, [[]]);
  center.register(op);
  const task = transferFor(op.controller.signal);
  const view = t.mock.method(task, 'view');
  t.mock.timers.tick(150);
  assert.deepEqual(snapshots.at(-1), []); // local preparation, no file
  task.hasFile = true;
  task.status = 'downloading';
  task.measure(400, 1000);
  const peer = t.mock.fn();
  const leavePeer = center.observeDownloads(peer);
  const broken = center.observeDownloads(() => { throw Error('observer unavailable'); });
  const before = view.mock.callCount();
  t.mock.timers.tick(1000);
  assert.equal(view.mock.callCount(), before + 1);
  assert.deepEqual(view.mock.calls.at(-1).arguments, [true]);
  assert.equal(peer.mock.calls.at(-1).arguments[0], snapshots.at(-1));
  assert.equal(snapshots.at(-1)[0].sample.bytes, 400);
  op.state = 'succeeded';
  center.finish(op);
  t.mock.timers.tick(1000);
  assert.deepEqual(snapshots.at(-1), []);
  const calls = peer.mock.callCount();
  t.mock.timers.tick(60_000);
  assert.equal(peer.mock.callCount(), calls);
  center.register({ ...op, state: 'running', kind: 'core.install', id: 'new', controller: new AbortController() });
  t.mock.timers.tick(150);
  assert.equal(peer.mock.callCount(), calls + 1);
  leave();
  leave();
  leavePeer();
  broken();
  t.mock.timers.tick(1000);
  assert.equal(peer.mock.callCount(), calls + 1);
});
