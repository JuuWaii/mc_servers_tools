import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { InstanceService } from '../runtime/instance-service.js';
import { createTokenStore } from '../auth/token.js';

const TOKEN = 'ab'.repeat(32);
const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const AUTH = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'),
    token: TOKEN,
    version: 'test',
    limits: {
      maxBodyBytes: 4096,
      eventBufferSize: 100,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: config.limits.eventBufferSize });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const app = createApp({
    config,
    bus,
    services: { instances, audit, runtimes, instanceService },
    tokenStore: createTokenStore(TOKEN),
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  ctx = { dir, db, app, base: `http://127.0.0.1:${app.server.address().port}` };
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function json(res) {
  return { status: res.status, headers: res.headers, body: await res.json() };
}

test('GET /health is public and reports experimental SQLite', async () => {
  const r = await json(await fetch(`${ctx.base}/health`));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sqlite, 'experimental');
  assert.ok(r.headers.get('x-request-id'));
});

test('instance endpoints require a bearer token', async () => {
  const r = await json(await fetch(`${ctx.base}/api/v1/instances`));
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'UNAUTHORIZED');
  assert.ok(r.body.error.requestId);
});

test('meta exposes real capabilities, remote=false in M1', async () => {
  const r = await json(await fetch(`${ctx.base}/api/v1/meta`, { headers: AUTH }));
  assert.equal(r.status, 200);
  assert.equal(r.body.capabilities.remote, false);
  assert.equal(r.body.capabilities.instances.create, true);
  assert.equal(Boolean(r.body.capabilities.backups), false);
  const builds = r.body.capabilities.core.managedLoaders;
  assert.deepEqual(builds.map(b => [b.source, b.gameVersion, b.build, b.javaMajor]).sort(), process.platform === 'darwin' ? [
    ['forge', '1.20.1', '47.4.28', 17], ['forge', '26.3', '66.1.8', 25],
    ['neoforge', '1.21.1', '21.1.268', 21], ['neoforge', '26.3', '26.3.0.109', 25],
  ] : []);
  for (const row of builds) assert.deepEqual(Object.keys(row).sort(), ['build', 'gameVersion', 'javaMajor', 'source']);
});

test('create instance writes isolated skeleton and is retrievable', async () => {
  const created = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ name: '生存服', mcVersion: '1.21.4', core: 'paper', coreVersion: '232', port: 30561 }),
    }),
  );
  assert.equal(created.status, 201);
  const instance = created.body.instance;
  assert.match(instance.id, /^[0-9a-f-]{36}$/);
  assert.equal(instance.state, 'stopped');
  assert.equal(instance.javaBinding, null);
  assert.equal(instance.metrics.tps, null);
  assert.equal(instance.metrics.tpsReason, 'no-source');
  assert.equal(instance.isolation.trustBoundary, 'same-user-process');
  assert.equal(instance.port, 30561);
  for (const dir of ['server', 'world', 'plugins', 'logs', 'backups', 'tmp']) {
    assert.ok(fs.existsSync(path.join(instance.isolation.rootDir, dir)), `missing ${dir}`);
  }

  const got = await json(await fetch(`${ctx.base}/api/v1/instances/${instance.id}`, { headers: AUTH }));
  assert.equal(got.status, 200);
  assert.equal(got.body.instance.name, '生存服');

  const listed = await json(await fetch(`${ctx.base}/api/v1/instances`, { headers: AUTH }));
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.nextCursor, null);
});

test('unknown instance is 404 with machine-readable code', async () => {
  const r = await json(await fetch(`${ctx.base}/api/v1/instances/0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee`, { headers: AUTH }));
  assert.equal(r.status, 404);
  assert.equal(r.body.error.code, 'INSTANCE_NOT_FOUND');
});

test('validation: unsupported core, bad version, duplicate port', async () => {
  const badCore = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ name: 'x', mcVersion: '1.21.4', core: 'bukkit' }),
    }),
  );
  assert.equal(badCore.status, 400);
  assert.equal(badCore.body.error.code, 'INSTANCE_CORE_UNSUPPORTED');

  const badVersion = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ name: 'x', mcVersion: 'latest', core: 'vanilla' }),
    }),
  );
  assert.equal(badVersion.status, 400);

  const dupPort = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ name: 'y', mcVersion: '1.21.4', core: 'vanilla', port: 30561 }),
    }),
  );
  assert.equal(dupPort.status, 409);
  assert.equal(dupPort.body.error.code, 'INSTANCE_PORT_CONFLICT');
});

test('request body limit and Origin check are enforced', async () => {
  const big = JSON.stringify({ name: 'big', mcVersion: '1.21.4', core: 'vanilla', pad: 'x'.repeat(5000) });
  const tooBig = await json(await fetch(`${ctx.base}/api/v1/instances`, { method: 'POST', headers: AUTH, body: big }));
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.error.code, 'PAYLOAD_TOO_LARGE');

  const badOrigin = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: { ...AUTH, origin: 'http://evil.example' },
      body: JSON.stringify({ name: 'o', mcVersion: '1.21.4', core: 'vanilla' }),
    }),
  );
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.body.error.code, 'ORIGIN_REJECTED');
});

async function readSse(url, headers, predicate, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const res = await fetch(url, { headers, signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!predicate(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (!text) throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return { status: res.status, text };
}

test('SSE receives instance.created and replays with Last-Event-ID', async () => {
  const live = readSse(`${ctx.base}/api/v1/events`, AUTH, (text) => text.includes('event: instance.created'));
  await new Promise((r) => setTimeout(r, 100));
  const created = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ name: 'SSE 服', mcVersion: '1.21.4', core: 'fabric', port: 30562 }),
    }),
  );
  assert.equal(created.status, 201);
  const liveResult = await live;
  assert.equal(liveResult.status, 200);
  assert.match(liveResult.text, /id: \d+/);
  assert.match(liveResult.text, /event: instance\.created/);
  assert.match(liveResult.text, /"topic":"instance\.created"/);

  const replay = await readSse(`${ctx.base}/api/v1/events`, { ...AUTH, 'last-event-id': '0' }, (text) =>
    text.includes('instance.created') && (text.match(/event: instance\.created/g) ?? []).length >= 2,
  );
  assert.equal((replay.text.match(/event: instance\.created/g) ?? []).length >= 2, true);
});


test('backups is disabled (501) and remote pairing is opt-in (501) by default', async () => {
  const created = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ name: '门禁', mcVersion: '1.21.4', core: 'paper', port: 30601 }),
    }),
  );
  assert.equal(created.status, 201);
  const id = created.body.instance.id;

  const backups = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/backups`, { headers: AUTH }));
  assert.equal(backups.status, 501);
  assert.equal(backups.body.error.code, 'NOT_IMPLEMENTED');

  const pair = await json(
    await fetch(`${ctx.base}/api/v1/auth/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABC' }),
    }),
  );
  assert.equal(pair.status, 501);
  assert.equal(pair.body.error.code, 'NOT_IMPLEMENTED');
});


test('metrics are real/nullable; delete retains data and writes audit', async () => {
  const created = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ name: '删除测试', mcVersion: '1.21.4', core: 'paper', port: 30602 }),
    }),
  );
  const id = created.body.instance.id;
  const metrics = await json(await fetch(`${ctx.base}/api/v1/instances/${id}/metrics`, { headers: AUTH }));
  assert.equal(metrics.status, 200);
  assert.equal(metrics.body.metrics.process, null);
  assert.ok(metrics.body.metrics.disk.totalBytes > 0);
  assert.equal(metrics.body.metrics.tps, null);
  assert.equal(metrics.body.metrics.tpsReason, 'no-source');

  const noConfirm = await json(await fetch(`${ctx.base}/api/v1/instances/${id}`, { method: 'DELETE', headers: AUTH }));
  assert.equal(noConfirm.status, 400);

  const deleted = await json(
    await fetch(`${ctx.base}/api/v1/instances/${id}?confirm=${encodeURIComponent('删除测试')}`, { method: 'DELETE', headers: AUTH }),
  );
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);
  assert.ok(deleted.body.retainedData.includes('/trash/'));
  const after = await json(await fetch(`${ctx.base}/api/v1/instances/${id}`, { headers: AUTH }));
  assert.equal(after.status, 404);
  const listAfter = await json(await fetch(`${ctx.base}/api/v1/instances`, { headers: AUTH }));
  assert.equal(listAfter.body.items.some((i) => i.id === id), false);
  const again = await json(await fetch(`${ctx.base}/api/v1/instances/${id}`, { method: 'DELETE', headers: AUTH }));
  assert.equal(again.status, 404);

  const audit = await json(await fetch(`${ctx.base}/api/v1/audit`, { headers: AUTH }));
  assert.equal(audit.status, 200);
  assert.ok(audit.body.items.some((e) => e.action === 'instance.delete' && e.instanceId === id));
});
