import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { JoinChecks } from '../runtime/join-check.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const admin = 'Bearer ' + randomBytes(32).toString('hex');
const remote = 'https://panel.example';
const route = id => '/api/v1/instances/' + id + '/join-check';
const example = {
  description: { text: 'private MOTD and link' }, favicon: 'data:image/png;base64,secret',
  version: { name: 'Paper 1.21.4', protocol: 769 },
  players: { online: 1, max: 13, sample: [{ id: randomUUID(), name: 'Alice' }] },
};

function varint(n) {
  return n < 128 ? [n] : [128 | (n & 127), n >> 7];
}

function frame(value) {
  const json = Buffer.from(JSON.stringify(value));
  const size = varint(json.length);
  return Buffer.concat([Buffer.from([...varint(json.length + 1 + size.length), 0, ...size]), json]);
}

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'join-check-'));
  const config = { ...loadConfig({ MC001_DATA_DIR: dataDir }), remoteEnabled: true, remoteOrigins: [remote] };
  const db = openDatabase(config.dbFile, fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bus = new EventBus();
  const instanceService = new InstanceService({ instances, audit, dataDir, bus });
  const manager = new ProcessManager({ db, instances, dataDir, bus, audit });
  const tokenStore = new SessionStore({ db, staticToken: admin.slice(7) });
  const services = { instances, instanceService, processManager: manager };
  const errors = [];
  const { server } = createApp({ config, services, bus, tokenStore, logger: { error: () => errors.push('unexpected error') } });
  const sockets = new Set();
  const f = { manager, instances, services, db, tokenStore, connections: 0, packets: 0, respond: socket => socket.end(frame(example)) };
  const game = createServer(socket => {
    f.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      f.onGameClose?.();
    });
    socket.once('data', data => { f.packets++; f.respond(socket, data); });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([game, server].map(s => new Promise(resolve => s.close(resolve))));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  for (const listener of [game, server]) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
  }
  f.port = game.address().port;
  const create = port => instanceService.create({ name: randomUUID(), core: 'paper', mcVersion: '1.21.4', port }).id;
  f.id = create(f.port);
  f.peer = create(null);
  f.attach = (id = f.id, pid = process.pid) => {
    const instance = instances.get(id);
    const rec = {
      child: { pid, exitCode: null, signalCode: null, stdin: { write: () => errors.push('command sent') } },
      procStartText: execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim(),
      listenPort: instance.port, gameVersion: instance.mcVersion, rootDir: instance.rootDir, startToken: randomUUID(),
      startedAtMs: Date.now(), spawnedAt: performance.now(), joinReady: true,
    };
    db.prepare('INSERT OR REPLACE INTO instance_process ' +
      '(instance_id,pid,start_token,bound_java_path,started_at_ms,proc_start_text,boot_epoch) VALUES (?,?,?,?,?,?,?)')
      .run(id, pid, rec.startToken, process.execPath, rec.startedAtMs, rec.procStartText, String(manager.bootEpoch));
    instances.setState(id, 'running', null, Date.now());
    manager.children.set(id, rec);
    return rec;
  };
  f.commands = () => ({ events: bus.seq, audits: audit.list().length });
  f.call = (path = route(f.id), { headers, method = 'GET', body } = {}, status = 200) => new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: server.address().port, path, method, agent: false,
      headers: { authorization: admin, ...headers },
    }, async res => {
      try {
        let text = '';
        for await (const chunk of res) text += chunk;
        assert.equal(res.statusCode, status);
        assert.equal(res.headers['cache-control'], 'no-store');
        if (status === 429) assert.equal(res.headers['retry-after'], '1');
        resolve(JSON.parse(text));
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(body);
  });
  return f;
}

function expectState(value, status, port, listenerOwned = false, info = {}) {
  assert.ok(Number.isSafeInteger(value.sampledAtMs) && value.sampledAtMs > 0);
  assert.deepEqual(value, {
    status, port, listenerOwned, gameVersion: '1.21.4', sampledAtMs: value.sampledAtMs,
    online: null, max: null, reportedVersion: null, protocol: null, ...info,
  });
}

test('only a direct static local administrator sees or can use join-check, even with remote access enabled', async t => {
  const f = await fixture(t);
  const meta = '/api/v1/meta';
  assert.equal((await f.call(meta)).capabilities.joinCheck, true);
  f.attach();
  for (const scopes of [['read'], ['read', 'operate', 'admin']]) {
    for (const instanceIds of [null, [f.id]]) {
      const { code } = f.tokenStore.createPairingCode({ scopes, instanceIds });
      const { token } = f.tokenStore.redeem({ code, clientName: 'static-local' });
      const headers = { authorization: 'Bearer ' + token };
      assert.equal((await f.call(meta, { headers })).capabilities.joinCheck, undefined);
      await f.call(undefined, { headers }, 403);
      await f.call(route(randomUUID()), { headers }, 403);
    }
  }
  for (const headers of [{ origin: remote }, { forwarded: 'by=localhost' }, { via: 'proxy' },
    { 'x-forwarded-for': '127.0.0.1' }, { 'x-real-ip': '127.0.0.1' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await f.call(meta, { headers })).capabilities.joinCheck, undefined);
    await f.call(undefined, { headers }, 403);
  }
  await f.call(undefined, { headers: { authorization: '' } }, 401);
  await f.call(undefined, { headers: { authorization: 'Bearer fake-guest' } }, 401);
  await f.call(route(randomUUID()), {}, 404);
  f.services.processManager = undefined;
  assert.equal((await f.call(meta)).capabilities.joinCheck, undefined);
  await f.call(undefined, {}, 404);
  assert.equal(f.connections, 0);
});

test('join-check refuses any host, port, path, method or body supplied by the caller before checking a socket', async t => {
  const f = await fixture(t);
  f.attach();
  for (const suffix of ['/', '/extra', '?', '?port=1234', '?host=localhost', '#fragment']) {
    await f.call(route(f.id) + suffix, {}, 400);
  }
  await f.call(route('bad'), {}, 400);
  await f.call(route(f.id).replace('/instances/', '/instances//'), {}, 400);
  await f.call('/api/v1/instances/discard/../' + f.id + '/join-check', {}, 400);
  await f.call(undefined, { method: 'POST' }, 405);
  await f.call(undefined, { headers: { 'content-length': 2 }, body: '{}' }, 400);
  await f.call(undefined, { headers: { 'transfer-encoding': 'chunked' }, body: '{}' }, 400);
  await f.call(undefined, { headers: { host: 'wrong.invalid' } }, 403);
  assert.equal(f.connections, 0);
});

test('stopped, detached, changed identity, misallocated port and stopping cases never open a socket', async t => {
  const f = await fixture(t);
  expectState(await f.call(), 'stopped', f.port);
  expectState(await f.call(route(f.peer)), 'stopped', null);
  f.instances.setState(f.id, 'starting', null, Date.now());
  expectState(await f.call(), 'starting', f.port);
  f.instances.setState(f.id, 'unknown', null, Date.now());
  expectState(await f.call(), 'unowned', f.port);
  f.attach();
  f.manager.children.delete(f.id);
  expectState(await f.call(), 'unowned', f.port);
  for (const changes of [{ startToken: 'stale' }, { procStartText: '' }, { listenPort: 0 }, { gameVersion: '1.21' },
    { rootDir: 'stale' }, { startedAtMs: 1 }]) {
    Object.assign(f.attach(), changes);
    expectState(await f.call(), 'unowned', f.port);
  }
  f.attach().child.exitCode = 0;
  expectState(await f.call(), 'unowned', f.port);
  f.attach().stopping = true;
  expectState(await f.call(), 'stopping', f.port);
  assert.equal(f.connections, 0);
});

test('real process ownership: the listener of another PID receives no TCP connection', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { env: {}, stdio: ['pipe', 'ignore', 'ignore'] });
  const exit = once(child, 'exit');
  t.after(async () => { child.stdin.end(); await exit; });
  await once(child, 'spawn');
  const rec = f.attach(f.id, child.pid);
  rec.joinReady = false;
  expectState(await f.call(), 'starting', f.port);
  f.attach(f.id, child.pid);
  expectState(await f.call(), 'unowned', f.port);
  assert.equal(f.connections, 0);
});

test('real process and HTTP: merge concurrent clicks, check the accepted tuple, redact payload, throttle and isolate', {
  skip: process.platform !== 'darwin',
}, async t => {
  const f = await fixture(t);
  f.attach();
  const before = f.commands();
  const packet = frame(example);
  f.respond = (socket, handshake) => {
    assert.equal(handshake.includes(Buffer.from('127.0.0.1')), true);
    assert.equal(handshake.readUInt16BE(handshake.length - 5), f.port);
    socket.write(packet.subarray(0, 1));
    setTimeout(() => socket.end(packet.subarray(1)), 75);
  };
  const views = await Promise.all(Array.from({ length: 6 }, () => f.call()));
  for (const view of views) {
    expectState(view, 'ready', f.port, true, { online: 1, max: 13, reportedVersion: '1.21.4', protocol: 769 });
    assert.deepEqual(view, views[0]);
  }
  assert.equal((await f.call(undefined, {}, 429)).error.code, 'JOIN_CHECK_BUSY');
  expectState(await f.call(route(f.peer)), 'stopped', null);
  assert.deepEqual(f.commands(), before);
  assert.equal(f.packets, 1);
  assert.equal(f.connections, 1);
});

test('untrusted response text, hidden counts, mismatches and malformed or absent evidence', async t => {
  const f = await fixture(t);
  const checks = new JoinChecks(f.manager, async () => true);
  const read = (payload, status, info) => {
    f.attach();
    f.respond = socket => socket.end(payload);
    return checks.check(f.id, () => true).then(value => expectState(value, status, f.port, true, info));
  };
  await read(frame({ version: { name: '1.20.4', protocol: 765 } }), 'version-mismatch',
    { reportedVersion: '1.20.4', protocol: 765 });
  await read(frame({ ...example, version: { name: '1.20.4', protocol: -1 } }), 'ready',
    { online: 1, max: 13, reportedVersion: '1.20.4' });
  for (const name of ['1.16–1.21', 'Paper 1.18.2 /private', 'Alice', '1.20.4\nsecret', '1.20.4 token', '127.0.0.1']) {
    await read(frame({ ...example, version: { name, protocol: 'secret' } }), 'ready', { online: 1, max: 13 });
  }
  await read(frame({ version: { name: 'PRIVATE', protocol: -2 }, players: { online: '1', max: 10 } }), 'unresponsive');
  await read(Buffer.concat([frame(example), Buffer.from('extra')]), 'unresponsive');
  await read(Buffer.from([255, 255, 255, 255, 255]), 'unresponsive');
  await read(Buffer.from([4, 0, 2, 0xff, 0xff]), 'unresponsive');
  f.attach().statusDisabled = true;
  const connections = f.connections;
  expectState(await checks.check(f.id, () => true), 'disabled', f.port, true);
  assert.equal(f.connections, connections);
  f.attach();
  f.respond = () => {};
  expectState(await checks.check(f.id, () => true), 'unresponsive', f.port, true);
});

test('a listener that has not yet accepted the exact peer stays in startup without sending a handshake', async t => {
  const f = await fixture(t);
  for (const phase of ['fresh', 'expired', 'previously-ready']) {
    const closed = Promise.withResolvers();
    f.onGameClose = closed.resolve;
    const rec = f.attach();
    rec.joinReady = phase === 'previously-ready';
    if (phase === 'expired') rec.spawnedAt -= 125_000;
    const calls = [];
    const checks = new JoinChecks(f.manager, async (owner, peer) => {
      assert.equal(owner, rec);
      calls.push(peer === null ? 'listener' : 'peer');
      return peer === null;
    });
    expectState(await checks.check(f.id, () => true), phase === 'fresh' ? 'starting' : 'unowned', f.port);
    await closed.promise;
    assert.deepEqual(calls, ['listener', 'peer', 'listener']);
    assert.equal(f.packets, 0);
    assert.equal(rec.joinReady, phase === 'previously-ready');
  }
});

test('a first reply cannot establish readiness after loss of listener ownership', async t => {
  const f = await fixture(t);
  const rec = f.attach();
  rec.joinReady = false;
  let listeners = 0;
  const checks = new JoinChecks(f.manager, async (_owner, peer) => peer !== null || ++listeners === 1);
  expectState(await checks.check(f.id, () => true), 'unowned', f.port);
  assert.equal(f.packets, 1);
  assert.equal(rec.joinReady, false);
});

test('listener replacement before the handshake sends no bytes, loss after status discards the reply', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const phase of ['listener', 'peer', 'after']) {
    const closed = Promise.withResolvers();
    f.onGameClose = closed.resolve;
    const rec = f.attach();
    const calls = [];
    const checks = new JoinChecks(f.manager, async (owner, peer) => {
      assert.equal(owner, rec);
      const point = peer !== null ? 'peer' : calls.length ? 'after' : 'listener';
      calls.push(point);
      return phase !== point;
    });
    expectState(await checks.check(f.id, () => true), 'unowned', f.port);
    // The server can accept after the client has already closed an
    // unproven connection. Wait for the socket to drain before counting.
    if (phase !== 'listener') await closed.promise;
    assert.deepEqual(calls, phase === 'listener' ? ['listener'] : ['listener', 'peer', 'after']);
    assert.equal(f.packets, phase === 'after' ? 1 : 0);
    assert.equal(f.connections, ['listener', 'peer', 'after'].indexOf(phase));
  }
});

test('process replacement, stopping, port changes, row changes and mid-check session revocation discard results', async t => {
  const f = await fixture(t);
  const local = f.tokenStore.staticStore;
  for (const phase of ['child', 'stop', 'port', 'token', 'credentials']) {
    const rec = f.attach();
    const checks = new JoinChecks(f.manager, async () => true);
    f.services.processManager = { joinCheck: checks.check.bind(checks) };
    f.respond = socket => {
      if (phase === 'child') f.manager.children.set(f.id, { ...rec });
      if (phase === 'stop') rec.stopping = true;
      if (phase === 'port') f.db.prepare('UPDATE instance SET server_port=NULL WHERE id=?').run(f.id);
      if (phase === 'token') f.db.prepare("UPDATE instance_process SET start_token='new' WHERE instance_id=?").run(f.id);
      if (phase === 'credentials') f.tokenStore.staticStore = null;
      socket.end(frame(example));
    };
    const value = await f.call(undefined, {}, phase === 'credentials' ? 403 : 409);
    assert.doesNotMatch(JSON.stringify(value), /Alice|769|MOTD|reportedVersion|127\.0\.0\.1|private|secret/);
    f.tokenStore.staticStore = local;
    f.db.prepare('UPDATE instance SET server_port=? WHERE id=?').run(f.port, f.id);
  }
  assert.equal(f.packets, 5);
});

test('loss of authorization during the listener check cannot reach the game', async t => {
  const f = await fixture(t);
  f.attach();
  const checks = new JoinChecks(f.manager, async () => {
    f.tokenStore.staticStore = null;
    return true;
  });
  f.services.processManager = { joinCheck: checks.check.bind(checks) };
  await f.call(undefined, {}, 403);
  assert.equal(f.connections, 0);
});

test('bounds concurrent samples and readers, frees the slot and never keeps a previous generation answer', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers();
  let probes = 0;
  const checks = new JoinChecks(f.manager, async () => {
    probes++;
    await gate.promise;
    return false;
  });
  const read = id => checks.check(id, () => true);
  const ids = [f.id];
  for (let port = 32001; ids.length < 5; port++) {
    if (port === f.port) continue;
    ids.push(f.services.instanceService.create({ name: randomUUID(), port, core: 'paper', mcVersion: '1.21.4' }).id);
  }
  for (const id of ids) f.attach(id);
  const shared = Array.from({ length: 16 }, () => read(f.id));
  const others = ids.slice(1, 4).map(read);
  try {
    await assert.rejects(read(f.id), { code: 'JOIN_CHECK_BUSY' });
    await assert.rejects(read(ids[4]), { code: 'JOIN_CHECK_BUSY' });
    assert.equal(probes, 4);
  } finally { gate.resolve(); }
  for (const item of await Promise.all([...shared, ...others])) assert.equal(item.status, 'unowned');
  const rec = f.attach();
  rec.joinReady = false;
  expectState(await read(f.id), 'starting', f.port);
  assert.equal(probes, 5);
  f.attach().spawnedAt = performance.now() - 125_000;
  f.manager.children.get(f.id).joinReady = false;
  expectState(await read(f.id), 'unowned', f.port);
  assert.equal(f.connections, 0);
});
