import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { ERRORS } from '../core/errors.js';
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
  return { center, sessions, request, register };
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
