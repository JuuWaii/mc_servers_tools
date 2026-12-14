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
  });
  const control = JSON.parse(await readFile(join(runtime, 'desktop-control.json'), 'utf8'));
  const read = extra => ipc(control, admin, extra);
  return { dataDir, admin, db, instances, processManager, tokenStore, glance, read, calls };
}

test('glance checks both current secrets, global static scopes, closure and the exact request shape', darwin, async t => {
  const { admin, db, tokenStore, glance, read, calls } = await fixture(t);
  glance.instances.insert({ id: randomUUID(), name: '松林', state: 'running', core: 'paper', mcVersion: '1.21.4',
    rootDir: '/private/synthetic', createdAtMs: 1, updatedAtMs: 1 });
  glance.maintenanceCountdown = { glance() { calls.push('countdown'); } };
  glance.transfers = { list() { calls.push('transfers'); return []; } };
  assert.deepEqual(await read({ token: secret() }), { ok: false, reason: 'unauthorized' });
  for (const extra of [{ sessionToken: undefined }, { instanceIds: [] }, { limit: 1 }, { sessionToken: 1 }]) {
    assert.deepEqual(await read(extra), { ok: false, reason: 'invalid-request' });
  }
  const denied = { ok: false, reason: 'FORBIDDEN' };
  const { code } = tokenStore.createPairingCode({ scopes: ['read', 'operate', 'admin'] });
  const paired = tokenStore.redeem({ code, clientName: 'static-local' });
  assert.deepEqual(await read({ sessionToken: paired.token }), denied);
  db.prepare('UPDATE auth_session SET expires_at_ms = ?').run(Date.now() - 1);
  assert.deepEqual(await read({ sessionToken: paired.token }), denied);
  for (const restrictions of [{ scopes: ['read'] }, { instanceIds: [randomUUID()] }]) {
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
  assert.deepEqual(await read(), { ok: false, reason: 'DESKTOP_GLANCE_UNAVAILABLE' });
  assert.deepEqual(await read({ action: 'desktop.glance.other' }), { ok: false, reason: 'invalid-request' });
  assert.deepEqual(calls, []);
  for (const action of ['eula.cancel', 'downloads.reveal', 'imports.inspect-directory', 'shutdown']) {
    await read({ action });
  }
  assert.deepEqual(calls, ['eula.cancel', 'downloads.reveal', 'imports.inspect-directory', 'shutdown']);
});

const idleDownloads = { active: 0, waiting: 0, paused: 0, processing: 0, bytesPerSecond: null };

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
    assert.deepEqual((await read()).downloads, { ...idleDownloads, active: 1 });
    return { size: 1000 };
  });
  task.verifyPackFile(1000);
  now += 1000;
  await task.run(2000, null, async () => {
    task.measure(512, 2000);
    assert.equal(center.list()[0].meter, 'starting');
    assert.deepEqual((await read()).downloads, { ...idleDownloads, active: 1, bytesPerSecond: 512 });
    now += 4000;
    assert.deepEqual((await read()).downloads, { ...idleDownloads, active: 1, bytesPerSecond: 0 });
    return { size: 2000 };
  });
  task.verifyPackFile(2000);
  assert.deepEqual((await read()).downloads, { ...idleDownloads, processing: 1 });
  op.state = 'succeeded';
  center.finish(op);
  assert.deepEqual((await read()).downloads, idleDownloads);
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
  for (const list of [() => { throw Error(admin); }, () => null, () => [file, null]]) {
    glance.transfers = { list };
    const reply = await read();
    assert.equal(reply.ok, true);
    assert.equal(reply.items[0].name, '松林');
    assert.ok(!Object.hasOwn(reply, 'downloads') && !JSON.stringify(reply).includes(admin));
  }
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

test('production daemon serves glance only on the original private socket and issues no invitations', darwin, async () => {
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
    assert.equal(summary.daemonPid, child.pid);
    assert.equal(summary.total, 1);
    assert.deepEqual(summary.downloads, idleDownloads);
    assert.ok(!Object.hasOwn(summary, 'countdowns'));
    assert.deepEqual(summary.items, [{ name: '松林', core: 'vanilla', mcVersion: '26.3', state: 'stopped',
      playersOnline: null, playersMax: null, uptimeSeconds: null, tps: null }]);
    for (const path of ['desktop/glance', 'desktop.glance', 'admin/glance', 'watch/glance']) {
      assert.equal((await http(path)).status, 404, path);
      // The invitation namespace rejects non-guest remote paths before routing.
      const expected = path === 'watch/glance' ? 403 : 404;
      assert.equal((await http(path, undefined, true)).status, expected, path);
      assert.equal((await http(path, { action: 'desktop.glance' }, true)).status, expected, path);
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
