import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { InstanceService } from '../runtime/instance-service.js';
import { createTokenStore } from '../auth/token.js';
import {
  acquireInstanceLock,
  buildStartToken,
  isPortAvailable,
  releaseInstanceLock,
  resolveInside,
  resolveWorldRoot,
} from '../runtime/isolation.js';

const TOKEN = 'ef'.repeat(32);
const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-iso-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'),
    token: TOKEN,
    version: 'test',
    limits: {
      maxBodyBytes: 8192,
      eventBufferSize: 100,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const runtimes = new RuntimeRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const app = createApp({
    config,
    bus,
    services: { instances, audit, runtimes, bindings, instanceService },
    tokenStore: createTokenStore(TOKEN),
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  ctx = { dir, db, app, instances, base: `http://127.0.0.1:${app.server.address().port}` };
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('resolveInside rejects absolute, dotdot and symlink escapes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-root-'));
  fs.mkdirSync(path.join(root, 'world'));
  try {
    assert.equal(resolveInside(root, 'world/region/r.0.0.mca'), path.join(root, 'world', 'region', 'r.0.0.mca'));
    assert.throws(() => resolveInside(root, '../outside'), (e) => e.code === 'PATH_ESCAPE');
    assert.throws(() => resolveInside(root, '/etc/passwd'), (e) => e.code === 'PATH_ESCAPE');

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-out-'));
    fs.symlinkSync(outside, path.join(root, 'escape-link'));
    assert.throws(() => resolveInside(root, 'escape-link/evil.txt'), (e) => e.code === 'PATH_ESCAPE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('level-name / world-container cannot escape the instance root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-world-'));
  try {
    assert.equal(resolveWorldRoot(root, 'level-name=world\n'), path.join(root, 'world'));
    assert.equal(resolveWorldRoot(root, 'level-name=w2\nworld-container=worlds\n'), path.join(root, 'worlds', 'w2'));
    assert.throws(() => resolveWorldRoot(root, 'level-name=../../etc\n'), (e) => e.code === 'PATH_ESCAPE');
    assert.throws(() => resolveWorldRoot(root, 'level-name=/abs\n'), (e) => e.code === 'PATH_ESCAPE');
    assert.throws(() => resolveWorldRoot(root, 'level-name=ok\nworld-container=../..\n'), (e) => e.code === 'PATH_ESCAPE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('port preflight detects a real listening socket', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const busyPort = server.address().port;
  assert.equal(await isPortAvailable(busyPort), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await isPortAvailable(busyPort), true);
});

test('instance lock is a single-owner CAS and releases only for the owner', () => {
  const created = ctx.instances.insert({
    id: '0199aaaa-bbbb-7ccc-8ddd-000000000001',
    name: 'lock',
    mcVersion: '1.21.4',
    core: 'vanilla',
    rootDir: path.join(ctx.dir, 'instances', 'lock'),
    state: 'stopped',
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  const first = acquireInstanceLock(ctx.db, created.id, { pid: 111 });
  assert.equal(first.ownerPid, 111);
  assert.throws(() => acquireInstanceLock(ctx.db, created.id, { pid: 222 }), (e) => e.code === 'INSTANCE_LOCKED');
  assert.equal(releaseInstanceLock(ctx.db, created.id, { pid: 222 }).released, false);
  assert.equal(releaseInstanceLock(ctx.db, created.id, { pid: 111 }).released, true);
  assert.equal(acquireInstanceLock(ctx.db, created.id, { pid: 222 }).ownerPid, 222);
});

test('start token is deterministic per process identity and argv', () => {
  const base = { bootEpoch: 100, pid: 42, procStartEpoch: 200, argv: ['java', '-jar', 'server.jar'] };
  assert.equal(buildStartToken(base), buildStartToken({ ...base }));
  assert.notEqual(buildStartToken(base), buildStartToken({ ...base, pid: 43 }));
  assert.notEqual(buildStartToken(base), buildStartToken({ ...base, argv: ['java', '-jar', 'other.jar'] }));
});

test('POST /instances/{id}/preflight reports real checks', async () => {
  const created = await fetch(`${ctx.base}/api/v1/instances`, {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({ name: 'preflight', mcVersion: '1.21.4', core: 'paper', port: 31801 }),
  }).then((r) => r.json());
  const id = created.instance.id;

  const ok = await fetch(`${ctx.base}/api/v1/instances/${id}/preflight`, {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify({}),
  }).then((r) => r.json());
  const portCheck = ok.checks.find((c) => c.name === 'port');
  assert.equal(portCheck.ok, true);
  assert.equal(ok.checks.find((c) => c.name === 'world_root').ok, true);
  assert.equal(ok.checks.find((c) => c.name === 'java_binding').ok, false);
  assert.equal(ok.ok, false, 'no Java binding yet');

  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(31801, '127.0.0.1', resolve));
  try {
    const busy = await fetch(`${ctx.base}/api/v1/instances/${id}/preflight`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ port: 31801 }),
    }).then((r) => r.json());
    assert.equal(busy.checks.find((c) => c.name === 'port').ok, false);
  } finally {
    await new Promise((resolve) => socket.close(resolve));
  }
});
