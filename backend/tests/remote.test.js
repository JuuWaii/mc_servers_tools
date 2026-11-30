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
import { SessionStore } from '../auth/sessions.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ADMIN = 'd5'.repeat(32);
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-remote-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'),
    token: ADMIN,
    version: 'test',
    remoteEnabled: true,
    remoteOrigins: ['http://127.0.0.1:9999'],
    backupsEnabled: false,
    limits: {
      maxBodyBytes: 65536,
      eventBufferSize: 100,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
      sseMaxPerSession: 2,
      sseMaxGlobal: 8,
      sseMaxPending: 10,
      authFailuresPerMinute: 100,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const runtimes = new RuntimeRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const tokenStore = new SessionStore({ db, staticToken: ADMIN });
  const app = createApp({
    config,
    bus,
    services: { instances, audit, runtimes, bindings, instanceService },
    tokenStore,
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const a = await fetch(`${base}/api/v1/instances`, {
    method: 'POST',
    headers: ADMIN_AUTH,
    body: JSON.stringify({ name: 'A', mcVersion: '1.21.4', core: 'paper', port: 36001 }),
  }).then((r) => r.json());
  const b = await fetch(`${base}/api/v1/instances`, {
    method: 'POST',
    headers: ADMIN_AUTH,
    body: JSON.stringify({ name: 'B', mcVersion: '1.21.4', core: 'paper', port: 36002 }),
  }).then((r) => r.json());
  ctx = { dir, db, app, base, tokenStore, idA: a.instance.id, idB: b.instance.id };
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function json(res) {
  return { status: res.status, headers: res.headers, body: await res.json() };
}

test('pairing yields a short-lived instance-scoped session; revoke invalidates it', async () => {
  const codeRes = await json(
    await fetch(`${ctx.base}/api/v1/auth/pair/code`, {
      method: 'POST',
      headers: ADMIN_AUTH,
      body: JSON.stringify({ scopes: ['read'], instanceIds: [ctx.idA], ttlMs: 60000 }),
    }),
  );
  assert.equal(codeRes.status, 201);
  assert.match(codeRes.body.code, /^[A-F0-9]{12}$/);

  const paired = await json(
    await fetch(`${ctx.base}/api/v1/auth/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: codeRes.body.code, clientName: 'remote-browser' }),
    }),
  );
  assert.equal(paired.status, 200);
  const token = paired.body.session.token;
  assert.match(token, /^[0-9a-f]{64}$/);

  const list = await json(await fetch(`${ctx.base}/api/v1/instances`, { headers: { authorization: `Bearer ${token}` } }));
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].id, ctx.idA);

  const forbidden = await fetch(`${ctx.base}/api/v1/instances/${ctx.idB}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(forbidden.status, 403);

  const revoked = await json(
    await fetch(`${ctx.base}/api/v1/auth/revoke`, {
      method: 'POST',
      headers: ADMIN_AUTH,
      body: JSON.stringify({ sessionId: paired.body.session.sessionId }),
    }),
  );
  assert.equal(revoked.status, 200);
  const afterRevoke = await fetch(`${ctx.base}/api/v1/instances`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(afterRevoke.status, 401);
});

test('pairing codes are one-time; repeated redeem fails', async () => {
  const codeRes = await json(
    await fetch(`${ctx.base}/api/v1/auth/pair/code`, {
      method: 'POST',
      headers: ADMIN_AUTH,
      body: JSON.stringify({ scopes: ['read'] }),
    }),
  );
  const body = JSON.stringify({ code: codeRes.body.code, clientName: 'once' });
  const first = await fetch(`${ctx.base}/api/v1/auth/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal(first.status, 200);
  const second = await fetch(`${ctx.base}/api/v1/auth/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal(second.status, 401);
});

test('pairing rejects null and unlisted origins without consuming the code', async () => {
  const codeRes = await json(await fetch(`${ctx.base}/api/v1/auth/pair/code`, {
    method: 'POST',
    headers: ADMIN_AUTH,
    body: JSON.stringify({ scopes: ['read'] }),
  }));
  assert.equal(codeRes.status, 201);
  const body = JSON.stringify({ code: codeRes.body.code, clientName: 'browser-origin-test' });

  for (const origin of ['null', 'https://unlisted.example']) {
    const denied = await fetch(`${ctx.base}/api/v1/auth/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body,
    });
    assert.equal(denied.status, 403);
    await denied.arrayBuffer();
  }
  const allowed = await fetch(`${ctx.base}/api/v1/auth/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:9999' }, body,
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://127.0.0.1:9999');
  await allowed.arrayBuffer();
});

test('CORS preflight is only allowed for configured remote origins', async () => {
  const allowed = await fetch(`${ctx.base}/api/v1/instances`, {
    method: 'OPTIONS',
    headers: { origin: 'http://127.0.0.1:9999', 'access-control-request-method': 'GET' },
  });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://127.0.0.1:9999');

  const denied = await fetch(`${ctx.base}/api/v1/instances`, {
    method: 'OPTIONS',
    headers: { origin: 'http://evil.example', 'access-control-request-method': 'GET' },
  });
  assert.equal(denied.status, 403);
});

test('remote capability is explicit and meta reports it', async () => {
  const meta = await json(await fetch(`${ctx.base}/api/v1/meta`, { headers: ADMIN_AUTH }));
  assert.equal(meta.body.capabilities.remote, true);
  const sessions = await json(await fetch(`${ctx.base}/api/v1/auth/sessions`, { headers: ADMIN_AUTH }));
  assert.equal(sessions.status, 200);
  assert.ok(sessions.body.items.length >= 1);
});


test('static local token gets a stable derived sessionId (no raw token)', () => {
  const a = ctx.tokenStore.verify(`Bearer ${ADMIN}`);
  const b = ctx.tokenStore.verify(`Bearer ${ADMIN}`);
  assert.match(a.sessionId, /^sid_[0-9a-f]{32}$/);
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(a.sessionId.includes(ADMIN), false);
});
