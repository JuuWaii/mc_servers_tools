import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { SessionStore } from '../auth/sessions.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { openDesktopControl } from '../server/desktop-control.js';
import { TransferCenter, transferFor } from '../sources/transfer-center.mjs';
import { followSegments, forgetSegments } from '../sources/range-progress.mjs';

const darwin = { skip: process.platform !== 'darwin' };
const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const secret = () => randomBytes(32).toString('hex');

async function ipc({ endpoint, token }, sessionToken, extra = {}) {
  const socket = net.createConnection(endpoint);
  socket.setTimeout(4000, () => socket.destroy(new Error('IPC timeout')));
  socket.end(JSON.stringify({ action: 'desktop.glance', token, sessionToken, ...extra }) + '\n');
  let text = '';
  socket.setEncoding('utf8');
  for await (const chunk of socket) text += chunk;
  assert.equal(text.split('\n').length, 2);
  assert.ok(text.endsWith('\n'));
  return JSON.parse(text);
}

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'glance-'));
  const runtime = join(dataDir, 'runtime');
  await mkdir(runtime);
  const db = openDatabase(join(dataDir, 'test.sqlite'), migrations);
  const instances = new InstanceRepository(db);
  const admin = secret();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const processManager = new ProcessManager({ db, instances, dataDir });
  const glance = { tokenStore, processManager, instances, isClosing: () => false };
  const calls = [];
  const exitListeners = process.listenerCount('exit');
  const server = await openDesktopControl({
    dataDir, nonce: randomUUID(), glance,
    shutdown: () => { calls.push('shutdown'); return { ok: false, reason: 'test' }; },
    directoryRequest: input => { calls.push(input.action); return { ok: true }; },
    revealDownload: input => { calls.push(input.action); return {}; },
    eulaRequest: input => { calls.push(input.action); return { ok: true }; },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
    assert.equal(process.listenerCount('exit'), exitListeners);
  });
  const control = JSON.parse(await readFile(join(runtime, 'desktop-control.json'), 'utf8'));
  const read = extra => ipc(control, admin, extra);
  return { dataDir, admin, db, instances, processManager, tokenStore, glance, read, calls };
}

for (const action of ['desktop.glance', 'desktop.downloads', 'desktop.navigation']) test(action +
  ' checks both current secrets, global static scopes, closure and the exact request shape', darwin, async t => {
  const { admin, db, tokenStore, glance, read: invoke, calls } = await fixture(t);
  const read = extra => invoke({ action, ...extra });
  glance.instances.insert({ id: randomUUID(), name: '松林', state: 'running', core: 'paper', mcVersion: '1.21.4',
    rootDir: '/private/synthetic', createdAtMs: 1, updatedAtMs: 1 });
  glance.maintenanceCountdown = { glance() { calls.push('countdown'); } };
  glance.transfers = { list() { calls.push('transfers'); return []; } };
  assert.deepEqual(await read({ token: secret() }), { ok: false, reason: 'unauthorized' });
  for (const extra of [{ sessionToken: undefined }, { instanceIds: [] }, { instanceId: randomUUID() },
    { nonce: randomUUID() }, { limit: 1 }, { sessionToken: 1 },
    { sessionToken: ' ' + admin }, { resource: {} }, { action: action + '.other' }]) {
    assert.deepEqual(await read(extra), { ok: false, reason: 'invalid-request' });
  }
  const denied = { ok: false, reason: 'FORBIDDEN' };
  const { code } = tokenStore.createPairingCode({ scopes: ['read', 'operate', 'admin'] });
  const paired = tokenStore.redeem({ code, clientName: 'static-local' });
  assert.deepEqual(await read({ sessionToken: paired.token }), denied);
  db.prepare('UPDATE auth_session SET expires_at_ms = ?').run(Date.now() - 1);
  assert.deepEqual(await read({ sessionToken: paired.token }), denied);
  for (const restrictions of [{ scopes: ['read'] }, { scopes: ['operate', 'admin'] }, { scopes: ['read', 'admin'] },
    { scopes: ['read', 'operate'] }, { instanceIds: [randomUUID()] }, { instanceIds: [] }]) {
    glance.tokenStore = new SessionStore({ db, staticToken: [{ token: admin, ...restrictions }] });
    assert.deepEqual(await read(), denied);
  }
  glance.tokenStore = new SessionStore({ db, staticToken: secret() });
  assert.deepEqual(await read(), denied);
  glance.tokenStore = tokenStore;
  glance.isClosing = () => true;
  assert.deepEqual(await read(), { ok: false, reason: 'DAEMON_CLOSING' });
  glance.isClosing = () => false;
  glance.instances = { desktopGlance() { throw new Error(admin); } };
  glance.transfers = { list() { throw new Error(admin); } };
  assert.deepEqual(await read(), { ok: false, reason: action.replace('.', '_').toUpperCase() + '_UNAVAILABLE' });
  assert.deepEqual(calls, []);
  for (const action of ['eula.cancel', 'downloads.reveal', 'imports.inspect-directory', 'shutdown']) {
    await read({ action });
  }
  assert.deepEqual(calls, ['eula.cancel', 'downloads.reveal', 'imports.inspect-directory', 'shutdown']);
});

const idleDownloads = { active: 0, waiting: 0, paused: 0, processing: 0, bytesPerSecond: null };
const downloadsOnly = { action: 'desktop.downloads' };
const navigation = { action: 'desktop.navigation' };

test('navigation binds every row, sample and countdown to one read-only page, including identical display names', darwin, async t => {
  const { db, instances, glance, read, calls, admin } = await fixture(t);
  const empty = await read(navigation);
  assert.deepEqual(empty, { ok: true, daemonPid: process.pid, sampledAtMs: empty.sampledAtMs,
    total: 0, items: [], instanceIds: [] });
  const rows = Array.from({ length: 10 }, (_, i) => instances.insert({
    id: randomUUID(), name: i < 2 ? '重复' : '/private/secret', state: i < 2 ? 'running' : 'stopped',
    core: 'paper', mcVersion: '1.21.' + i, rootDir: '/private/test', port: 31000 + i,
    createdAtMs: 1, updatedAtMs: i + 1, deletedAtMs: i === 9 ? 42 : null,
  }));
  const page = t.mock.method(instances, 'desktopGlance');
  const samples = t.mock.method(glance.processManager, 'watchSnapshot');
  const countdown = { action: 'stop', state: 'waiting', remainingSeconds: 42 };
  glance.maintenanceCountdown = { glance: id => id === rows[1].id ? { ...countdown, id, secret: admin } : null };
  glance.transfers = { list: () => [] };
  const demand = t.mock.fn();
  glance.sampling = { noteGlance: demand };
  db.exec('PRAGMA query_only=ON');
  const order = [1, 0, 8, 7, 6, 5, 4, 3].map(i => rows[i]);
  const first = await read(navigation);
  assert.equal(first.total, 9);
  assert.equal(page.mock.callCount(), 1);
  assert.deepEqual(first.instanceIds, order.map(row => row.id));
  assert.deepEqual(first.items.map(item => item.mcVersion), order.map(row => row.mcVersion));
  assert.deepEqual(first.items.map(item => item.name), ['重复', '重复', ...Array(6).fill('服务器')]);
  assert.deepEqual(samples.mock.calls.map(call => call.arguments), first.instanceIds.map(id => [id, first.sampledAtMs]));
  assert.deepEqual(demand.mock.calls.map(call => call.arguments[0].map(row => row.id)), [first.instanceIds]);
  assert.deepEqual(first.countdowns, [{ index: 0, ...countdown }]);
  assert.deepEqual(first.downloads, idleDownloads);
  const legacy = await read();
  assert.deepEqual(first, { ...legacy, sampledAtMs: first.sampledAtMs, instanceIds: first.instanceIds });
  assert.ok(!Object.hasOwn(legacy, 'instanceIds') && !Object.hasOwn(await read(downloadsOnly), 'instanceIds'));
  assert.doesNotMatch(JSON.stringify(first), /private|secret|rootDir|token|port/i);
  for (const item of first.items) assert.deepEqual(Object.keys(item).sort(),
    ['core', 'mcVersion', 'name', 'playersMax', 'playersOnline', 'state', 'tps', 'uptimeSeconds']);
  assert.ok(!JSON.stringify(first).includes(admin));
  assert.ok(rows.every(row => !JSON.stringify(legacy).includes(row.id)));
  db.exec('PRAGMA query_only=OFF');
  instances.setState(rows[0].id, 'stopping', null, 100);
  db.exec('PRAGMA query_only=ON');
  const next = await read(navigation);
  assert.equal(page.mock.callCount(), 3);
  assert.deepEqual(next.instanceIds, [rows[0].id, rows[1].id, ...first.instanceIds.slice(2)]);
  assert.deepEqual(next.countdowns, [{ index: 1, ...countdown }]);
  assert.equal(next.items[0].state, 'stopping');
  assert.equal(db.prepare('SELECT count(*) n FROM audit_log').get().n, 0);
  assert.deepEqual(calls, []);
});

test('navigation rejects the entire invalid selection before sampling without exposing rows or trying other actions', darwin, async t => {
  const { glance, read, calls, admin } = await fixture(t);
  const id = '12345678-9abc-4def-8123-456789abcdef';
  glance.sampling = { noteGlance: () => calls.push('sampling') };
  glance.processManager = { watchSnapshot: () => calls.push('sample') };
  glance.transfers = { list: () => calls.push('downloads') };
  for (const ids of [[id, id], [id, id.toUpperCase()], [id.toUpperCase()], [id, admin], [id, id + '\n'],
    [id, null], [id, undefined], [id, 3], [id, [id]], [id, 'not-a-uuid'], Array.from({ length: 9 }, () => randomUUID())]) {
    glance.instances = { desktopGlance: () => ({ total: ids.length, rows: ids.map(id => ({ id, name: admin })) }) };
    assert.deepEqual(await read(navigation), { ok: false, reason: 'DESKTOP_NAVIGATION_UNAVAILABLE' });
  }
  assert.deepEqual(calls, []);
});

test('downloads only reads live counters after authentication, even when all instance services are unavailable', darwin, async t => {
  const { glance, db, admin, read, calls } = await fixture(t);
  db.exec('PRAGMA query_only=ON');
  const forbidden = t.mock.fn(() => { throw Error(admin); });
  for (const name of ['instances', 'sampling', 'processManager', 'maintenanceCountdown']) {
    Object.defineProperty(glance, name, { get: forbidden });
  }
  const prepare = t.mock.method(db, 'prepare', forbidden);
  const row = { state: 'downloading', meter: 'active', speed: 321, bytes: 700, total: 800, connections: 2,
    segments: [{ size: 400, bytes: 400 }, { size: 400, bytes: 300 }],
    id: secret(), name: admin, instanceId: randomUUID(), label: 'private', path: '/private', url: 'https://example.invalid' };
  const list = t.mock.fn(() => [row, { state: 'queued' }, { state: 'paused' }, { state: 'verifying' }]);
  glance.transfers = { list };
  const then = Date.now();
  const reply = await read(downloadsOnly);
  assert.ok(Number.isSafeInteger(reply.sampledAtMs) && reply.sampledAtMs >= then && reply.sampledAtMs <= Date.now());
  assert.deepEqual(reply, { ok: true, daemonPid: process.pid, sampledAtMs: reply.sampledAtMs,
    downloads: { active: 1, waiting: 1, paused: 1, processing: 1, bytesPerSecond: 321,
      progress: { scope: 'file', receivedBytes: 700, totalBytes: 800 } } });
  assert.equal(list.mock.callCount(), 1);
  glance.tokenStore = new SessionStore({ db, staticToken: secret() });
  assert.deepEqual(await read(downloadsOnly), { ok: false, reason: 'FORBIDDEN' });
  assert.equal(list.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(forbidden.mock.callCount(), 0);
  assert.deepEqual(calls, []);
});

test('both desktop views only expose consistent whole-file or aggregate byte progress for one download', darwin, async t => {
  const { glance, read, admin } = await fixture(t);
  const file = { state: 'downloading', meter: 'starting', speed: 0, bytes: 12, total: 24 };
  const group = { receivedBytes: 800, verifiedBytes: 780, totalBytes: 1500, label: admin, url: admin };
  async function check(tasks, expected) {
    glance.transfers = { list: () => tasks };
    const reply = await read(downloadsOnly);
    assert.deepEqual(reply.downloads, expected);
    assert.deepEqual((await read()).downloads, expected);
    assert.ok(!JSON.stringify(reply).includes(admin));
  }
  const one = { ...idleDownloads, active: 1 };
  await check([], idleDownloads);
  await check([{ ...file, bytes: 0 }], { ...one, progress: { scope: 'file', receivedBytes: 0, totalBytes: 24 } });
  await check([{ ...file, kind: 'import.commit', phase: 'pack-download' }],
    { ...one, progress: { scope: 'file', receivedBytes: 12, totalBytes: 24 } });
  for (const scope of ['pack', 'libraries']) {
    const rate = scope === 'pack' ? 'packRate' : 'libraryRate';
    const batch = { ...file, [scope]: group, [rate]: { meter: 'active', speed: 1000 } };
    const known = { ...one, bytesPerSecond: 1000 };
    await check([batch], { ...known, progress: { scope, receivedBytes: 800, totalBytes: 1500 } });
    await check([batch, { ...file, state: 'paused' }, { ...file, state: 'waiting' }],
      { ...known, paused: 1, waiting: 1, progress: { scope, receivedBytes: 800, totalBytes: 1500 } });
    await check([batch, batch], { ...idleDownloads, active: 2, bytesPerSecond: 2000 });
    await check([file, batch], { ...idleDownloads, active: 2 });
    for (const incomplete of [undefined, null, {}, { ...group, totalBytes: null },
      { ...group, verifiedBytes: 801 }, { ...group, receivedBytes: 1501 }]) {
      await check([{ ...batch, [scope]: incomplete }], known);
    }
  }
  for (const bad of [{ total: 0 }, { total: null }, { bytes: null }, { bytes: -1 }, { total: 1 },
    { total: Number.MAX_SAFE_INTEGER + 1 }, { bytes: '12' }, { bytes: 0.1 }, { bytes: NaN },
    { files: { completed: 1, total: 2 } }, { kind: 'import.commit', phase: 'download' },
    { phase: 'loader-libraries' }, { parallelProgress: [file, file] }, { pack: group, libraries: group }]) {
    await check([{ ...file, ...bad }], one);
  }
});

test('glance pairs only the selected rows with their own countdowns and recomputes indices after sorting', darwin, async t => {
  const { instances, glance, db, admin, read } = await fixture(t);
  const rows = Array.from({ length: 10 }, (_, i) => instances.insert({
    id: randomUUID(), name: 'Row ' + i, state: i === 0 ? 'stopping' : 'running',
    core: 'paper', mcVersion: '1.21.4', rootDir: '/private/synthetic', createdAtMs: 1, updatedAtMs: i + 1,
  }));
  const restart = { action: 'restart', state: 'waiting', remainingSeconds: 1800 };
  const stopping = { action: 'stop', state: 'executing', remainingSeconds: 0 };
  const plans = new Map([[rows[0].id, stopping], [rows[9].id, restart], [rows[2].id, restart]]);
  const snapshot = t.mock.fn(id => plans.has(id) ? {
    ...plans.get(id), index: 42, id, token: admin, pid: 123, actor: admin, path: '/private', command: 'say secret',
  } : null);
  glance.maintenanceCountdown = { glance: snapshot };
  const first = await read();
  assert.deepEqual(first.countdowns, [{ index: 0, ...restart }, { index: 7, ...restart }]);
  assert.deepEqual(snapshot.mock.calls.map(call => call.arguments),
    rows.slice(2).reverse().map(row => [row.id, row.state, first.sampledAtMs]));
  instances.setState(rows[0].id, 'stopping', null, 100);
  db.exec('PRAGMA query_only=ON');
  const next = await read();
  assert.deepEqual(next.countdowns, [{ index: 0, ...stopping }, { index: 1, ...restart }]);
  assert.deepEqual(next.countdowns.map(entry => next.items[entry.index].name), ['Row 0', 'Row 9']);
  assert.equal(snapshot.mock.callCount(), 16);
  assert.ok(!JSON.stringify(next).includes(admin));
  assert.ok(rows.every(row => !JSON.stringify(next).includes(row.id)));
});

test('invalid or unavailable countdowns are isolated per row and never suppress the rest of glance', darwin, async t => {
  const { instances, glance, read, admin } = await fixture(t);
  const rows = Array.from({ length: 2 }, (_, i) => instances.insert({
    id: randomUUID(), name: 'Row ' + i, state: 'running', core: 'paper', mcVersion: '1.21.4',
    rootDir: '/private/synthetic', createdAtMs: 1, updatedAtMs: i + 1,
  }));
  const valid = { action: 'stop', state: 'waiting', remainingSeconds: 1 };
  glance.transfers = { list: () => [] };
  glance.maintenanceCountdown = { glance(id) {
    if (id === rows[1].id) throw Error(admin);
    return valid;
  } };
  const mixed = await read();
  assert.deepEqual(mixed.countdowns, [{ index: 1, ...valid }]);
  assert.ok(!JSON.stringify(mixed).includes(admin));
  for (const bad of [() => null, () => { throw Error(admin); }, () => ({ ...valid, state: 'executing' }),
    () => ({ ...valid, state: 'cancelled' }), () => ({ ...valid, action: admin }),
    ...[-1, 1801, 1.1, NaN, null, '1'].map(remainingSeconds => () => ({ ...valid, remainingSeconds }))]) {
    glance.maintenanceCountdown = { glance: bad };
    const reply = await read();
    assert.equal(reply.ok, true);
    assert.equal(reply.items.length, 2);
    assert.deepEqual(reply.downloads, idleDownloads);
    assert.ok(!Object.hasOwn(reply, 'countdowns'));
  }
});

test('glance counts unfinished tasks once and returns only global totals', darwin, async t => {
  const { db, glance, read } = await fixture(t);
  db.exec('PRAGMA query_only=ON');
  const states = ['preparing', 'queued', 'waiting', 'paused', 'retrying', 'verifying', 'processing',
    'failed', 'succeeded', 'cancelled'];
  const tasks = states.map(state => ({ state, meter: 'active', speed: 999, id: secret(), instanceId: randomUUID(),
    label: 'private', url: 'https://example.invalid/private', path: '/private/synthetic' }));
  const list = t.mock.fn(() => tasks);
  glance.transfers = { list };
  const counts = { ...idleDownloads, waiting: 2, paused: 1, processing: 4 };
  assert.deepEqual((await read()).downloads, counts);
  tasks.push({ state: 'downloading', meter: 'active', speed: 1024, connections: 4 },
    { state: 'downloading', meter: 'active', speed: 111, libraryRate: { speed: 500, meter: 'active' } },
    { state: 'downloading', meter: 'active', speed: 999, packRate: { speed: 500, meter: 'active' } });
  const reply = await read();
  assert.deepEqual(reply, { ok: true, daemonPid: process.pid, total: 0, items: [], sampledAtMs: reply.sampledAtMs,
    downloads: { ...counts, active: 3, bytesPerSecond: 2024 } });
  assert.equal(list.mock.callCount(), 2);
  glance.transfers.list = () => tasks.filter(task => ['failed', 'cancelled', 'succeeded'].includes(task.state));
  assert.deepEqual((await read()).downloads, idleDownloads);
});

test('glance uses the real pack meter across file boundaries and distinguishes startup from a stall', darwin, async t => {
  const { dataDir, glance, read } = await fixture(t);
  const center = new TransferCenter(dataDir);
  glance.transfers = center;
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const op = { controller: new AbortController(), id: secret(), kind: 'import.commit', state: 'running',
    instanceId: randomUUID(), progress: { phase: 'download', done: 0, total: 2 }, cancellable: true };
  center.register(op);
  const task = transferFor(op.controller.signal);
  task.beginPack([{ size: 1000 }, { size: 2000 }], 'private file');
  assert.deepEqual((await read()).downloads, idleDownloads); // Local-only until the first transfer.
  await task.run(1000, null, async () => {
    task.measure(1000, 1000);
    assert.deepEqual((await read()).downloads, { ...idleDownloads, active: 1,
      progress: { scope: 'pack', receivedBytes: 1000, totalBytes: 3000 } });
    return { size: 1000 };
  });
  task.verifyPackFile(1000);
  now += 1000;
  await task.run(2000, null, async () => {
    task.measure(512, 2000);
    assert.equal(center.list()[0].meter, 'starting');
    const progress = { scope: 'pack', receivedBytes: 1512, totalBytes: 3000 };
    const expected = { ...idleDownloads, active: 1, bytesPerSecond: 512, progress };
    assert.deepEqual((await read()).downloads, expected);
    assert.deepEqual((await read(downloadsOnly)).downloads, expected);
    now += 4000;
    assert.deepEqual((await read()).downloads, { ...expected, bytesPerSecond: 0 });
    return { size: 2000 };
  });
  task.verifyPackFile(2000);
  assert.deepEqual((await read()).downloads, { ...idleDownloads, processing: 1 });
  op.state = 'succeeded';
  center.finish(op);
  assert.deepEqual((await read()).downloads, idleDownloads);
});

test('compact snapshots skip history, hidden inputs and range details and use the whole resumed offset', darwin, async t => {
  const { dataDir, glance, read } = await fixture(t);
  const center = new TransferCenter(dataDir);
  glance.transfers = center;
  const register = (kind, state) => {
    const op = { controller: new AbortController(), id: secret(), kind, state, progress: { phase: 'download' } };
    center.register(op);
    const task = transferFor(op.controller.signal);
    if (state === 'succeeded') center.finish(op);
    return task;
  };
  const unexpected = t.mock.fn(() => { throw Error('full view'); });
  for (let i = 0; i < 50; i++) register('core.library.download', 'succeeded').view = unexpected;
  register('import.commit', 'running').view = unexpected;
  register('components.install', 'running').view = unexpected;
  center.list = unexpected;
  const task = register('runtime.library.install', 'running');
  await task.run(5000, null, async () => {
    task.resumedBytes = 1000;
    task.connections = 2;
    task.measure(2300, 5000);
    task.reservation = {};
    followSegments(task, [{ start: 0, next: 1100, end: 2500 }, { start: 2500, next: 3700, end: 5000 }], { has: unexpected });
    try {
      const expected = { ...idleDownloads, active: 1, progress: { scope: 'file', receivedBytes: 2300, totalBytes: 5000 } };
      assert.deepEqual((await read(downloadsOnly)).downloads, expected);
      assert.deepEqual((await read()).downloads, expected);
      assert.equal(unexpected.mock.callCount(), 0);
    } finally {
      forgetSegments(task);
      task.reservation = null;
    }
    return { size: 5000 };
  });
  assert.deepEqual((await read(downloadsOnly)).downloads, { ...idleDownloads, processing: 1 });
});

test('live loader windows include cached and in-flight bytes without using the primary lane as a denominator', darwin, async t => {
  const { dataDir, glance, read } = await fixture(t);
  const center = new TransferCenter(dataDir);
  glance.transfers = center;
  const op = { controller: new AbortController(), id: secret(), kind: 'core.installer.install', state: 'running',
    progress: { phase: 'downloading', libraryIndex: 2, libraryCount: 3 } };
  center.register(op);
  const task = transferFor(op.controller.signal);
  const entries = [100, 200, 400].map(size => ({ size, sha256: secret() }));
  task.beginLibraries(entries);
  task.verifyLibrary(100, true);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let active = 0;
  const done = task.runSmallFiles(entries, 1, 3, async (index, lane) => {
    lane.status = 'downloading';
    lane.requesting = true;
    lane.measure(index * 30, lane.total, 1);
    if (++active === 2) started.resolve();
    await release.promise;
    task.verifyLibrary(lane.total, false, lane);
  });
  try {
    await started.promise;
    const [full] = center.list();
    assert.equal(full.parallelProgress.length, 2);
    assert.equal(full.total, 200);
    const expected = { ...idleDownloads, active: 1, progress: { scope: 'libraries', receivedBytes: 190, totalBytes: 700 } };
    assert.deepEqual((await read(downloadsOnly)).downloads, expected);
    assert.deepEqual((await read()).downloads, expected);
  } finally {
    release.resolve();
    await done;
  }
});

test('glance never sums incomplete or invalid speeds and isolates unavailable transfer snapshots', darwin, async t => {
  const { glance, read, instances, admin } = await fixture(t);
  instances.insert({ id: randomUUID(), name: '松林', state: 'stopped', core: 'paper', mcVersion: '1.21.4',
    rootDir: '/private/synthetic', createdAtMs: 1, updatedAtMs: 1 });
  const file = { state: 'downloading', meter: 'active', speed: 10 };
  for (const invalid of [{ packRate: { meter: 'starting', speed: 0 } }, { meter: undefined }, { speed: -1 },
    { speed: NaN }, { speed: 1.1 }, { speed: '1' }, { speed: Number.MAX_SAFE_INTEGER }, { packRate: {} }]) {
    glance.transfers = { list: () => [{ ...file, ...invalid }, file] };
    assert.deepEqual((await read()).downloads, { ...idleDownloads, active: 2 });
  }
  for (const transfers of [undefined, { list() { throw Error(admin); } }, { list: () => null },
    { list: () => [file, null] }, { liveDownloads() { throw Error(admin); }, list: () => [file] }]) {
    glance.transfers = transfers;
    assert.deepEqual(await read(downloadsOnly), { ok: false, reason: 'DESKTOP_DOWNLOADS_UNAVAILABLE' });
    const reply = await read();
    assert.equal(reply.ok, true);
    assert.equal(reply.items[0].name, '松林');
    assert.ok(!Object.hasOwn(reply, 'downloads') && !JSON.stringify(reply).includes(admin));
  }
});

test('light reads reuse statements but not instance rows, permissions, filters or cursors', async t => {
  const db = openDatabase(':memory:', migrations);
  t.after(() => db.close());
  const instances = new InstanceRepository(db);
  const prepare = t.mock.method(db, 'prepare');
  assert.equal(instances.desktopGlance().total, 0);
  assert.deepEqual(instances.list().items, []);
  const [first, second] = [1, 2].map(i => instances.insert({
    id: randomUUID(), name: 'Server ' + i, core: 'paper', mcVersion: '1.21.4',
    state: 'stopped', rootDir: '/synthetic/' + i, createdAtMs: i, updatedAtMs: i,
  }));
  instances.setState(first.id, 'running', null, 3);
  prepare.mock.resetCalls();
  assert.equal(instances.desktopGlance().rows[0].id, first.id);
  const page = instances.list({ limit: 1 });
  assert.deepEqual(page.items.map(row => row.id), [second.id]);
  assert.equal(prepare.mock.callCount(), 0);
  for (const query of [{ cursor: page.nextCursor }, { allowedIds: [first.id] }, { state: 'running' }]) {
    assert.deepEqual(instances.list(query).items.map(row => row.id), [first.id]);
    assert.deepEqual(instances.list({ allowedIds: [] }).items, []);
    assert.equal(instances.list().items.length, 2);
  }
  db.prepare('UPDATE instance SET deleted_at_ms = 4 WHERE id = ?').run(first.id);
  assert.equal(instances.desktopGlance().total, 1);
  assert.deepEqual(instances.list().items.map(row => row.id), [second.id]);
});

test('a read-only snapshot counts the entire catalog and projects only eight stable, active-first rows', darwin, async t => {
  const { db, instances, processManager, read } = await fixture(t);
  const empty = await read();
  assert.deepEqual(empty, { ok: true, daemonPid: process.pid, sampledAtMs: empty.sampledAtMs, total: 0, items: [] });
  const now = Date.now();
  const insert = (name, state, updatedAtMs, deletedAtMs = null) => instances.insert({
    id: randomUUID(), name, state, updatedAtMs, deletedAtMs, core: 'paper', mcVersion: '1.21.4',
    createdAtMs: 1, rootDir: '/private/synthetic', stateReason: 'hidden status',
  });
  db.exec('BEGIN');
  for (let n = 0; n < 300; n++) insert('Idle ' + n, 'stopped', 100 + n);
  insert('Deleted', 'running', 900, now);
  const running = insert('Live', 'running', 3);
  const ties = [insert('Starting', 'starting', 2), insert('Stopping', 'stopping', 2)];
  insert('Old', 'running', 1);
  db.exec('COMMIT');
  db.exec('PRAGMA query_only=ON');
  const rec = { child: { exitCode: null, signalCode: null }, startedAtMs: now - 30500, stopping: false,
    playerSample: { startedAtMs: now, counts: { online: 0, max: 40, players: ['hidden'] } } };
  processManager.children.set(running.id, rec);
  const sample = t.mock.method(processManager, 'watchSnapshot');
  const response = await read();
  assert.equal(sample.mock.callCount(), 8);
  assert.equal(response.total, 304);
  assert.equal(response.daemonPid, process.pid);
  assert.ok(response.sampledAtMs >= now);
  assert.deepEqual(response.items.map(item => item.name), [
    'Live', ...ties.sort((a, b) => b.id.localeCompare(a.id)).map(row => row.name), 'Old',
    'Idle 299', 'Idle 298', 'Idle 297', 'Idle 296',
  ]);
  assert.deepEqual(response.items[0], { name: 'Live', core: 'paper', mcVersion: '1.21.4', state: 'running',
    playersOnline: 0, playersMax: 40, uptimeSeconds: Math.floor((response.sampledAtMs - rec.startedAtMs) / 1000), tps: null });
  assert.equal(response.items[3].state, 'unknown');
  assert.doesNotMatch(JSON.stringify(response), /private|hidden|Deleted|instanceId|rootDir|port|token/);
  rec.playerSample.startedAtMs -= 10_000;
  const again = await read();
  assert.equal(again.items[0].playersOnline, null);
  assert.deepEqual(again.items.slice(1), response.items.slice(1));
  assert.equal(db.prepare('SELECT count(*) n FROM audit_log').get().n, 0);
});

async function ready(file) {
  for (let i = 0; i < 120; i++) {
    try { return JSON.parse(await readFile(file, 'utf8')); } catch { await delay(50); }
  }
  throw new Error('isolated daemon did not start');
}

test('production daemon serves all three snapshots only on the original private socket and issues no invitations', darwin, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'glance-daemon-'));
  const admin = secret();
  const origin = 'https://remote.example.test';
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server/main.js', import.meta.url))], {
    env: { PATH: process.env.PATH, HOME: dataDir, TMPDIR: dataDir, MC001_DATA_DIR: dataDir, MC001_TOKEN: admin,
      MC001_SHELL_NONCE: randomUUID(), MC001_REMOTE: '1', MC001_REMOTE_ORIGINS: origin },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk; });
  try {
    const { port } = await ready(join(dataDir, 'daemon.json'));
    const control = await ready(join(dataDir, 'runtime', 'desktop-control.json'));
    const http = async (path, body, remote = false) => fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json', ...(remote && { origin }) },
    });
    const created = await http('instances', { name: '松林', core: 'vanilla', mcVersion: '26.3' });
    assert.equal(created.status, 201);
    const summary = await ipc(control, admin);
    const targets = await ipc(control, admin, navigation);
    const { instance } = await created.json();
    assert.deepEqual(targets, { ...summary, sampledAtMs: targets.sampledAtMs, instanceIds: [instance.id] });
    assert.ok(!JSON.stringify(summary).includes(instance.id));
    const transfers = await ipc(control, admin, downloadsOnly);
    assert.deepEqual(transfers, { ok: true, daemonPid: child.pid, sampledAtMs: transfers.sampledAtMs, downloads: idleDownloads });
    assert.equal(summary.daemonPid, child.pid);
    assert.equal(summary.total, 1);
    assert.deepEqual(summary.downloads, idleDownloads);
    assert.ok(!Object.hasOwn(summary, 'countdowns'));
    assert.deepEqual(summary.items, [{ name: '松林', core: 'vanilla', mcVersion: '26.3', state: 'stopped',
      playersOnline: null, playersMax: null, uptimeSeconds: null, tps: null }]);
    for (const name of ['glance', 'downloads', 'navigation']) {
      for (const path of ['desktop/' + name, 'desktop.' + name, 'admin/' + name, 'watch/' + name]) {
        const action = { action: 'desktop.' + name };
        assert.equal((await http(path)).status, 404, path);
        assert.equal((await http(path, action)).status, 404, path);
        // The invitation namespace rejects non-guest remote paths before routing.
        const expected = path.startsWith('watch/') ? 403 : 404;
        assert.equal((await http(path, undefined, true)).status, expected, path);
        assert.equal((await http(path, action, true)).status, expected, path);
      }
    }
    assert.deepEqual(await (await http('watch/invitations')).json(), { items: [] });
    assert.ok(!logs.includes(admin) && !logs.includes(control.token));
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    const [code] = await exited;
    await rm(dataDir, { recursive: true, force: true });
    assert.equal(code, 0);
  }
});
