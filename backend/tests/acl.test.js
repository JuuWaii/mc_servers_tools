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
import { InstanceLocks } from '../runtime/instance-locks.js';
import { OperationService } from '../runtime/operations.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { randomUUID } from 'node:crypto';
import { JavaService } from '../runtime/java-service.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ADMIN = 'a1'.repeat(32);
const SCOPED = 'b2'.repeat(32);
const READONLY = 'c3'.repeat(32);

const auth = (token) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const AUTH_ADMIN = auth(ADMIN);
const AUTH_SCOPED = auth(SCOPED);
const AUTH_RO = auth(READONLY);

let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-acl-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'),
    token: ADMIN,
    version: 'test',
    limits: {
      maxBodyBytes: 8192,
      eventBufferSize: 100,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
      sseMaxPerSession: 2,
      sseMaxGlobal: 8,
      sseMaxPending: 10,
      authFailuresPerMinute: 5,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir });

  const sessions = new Map([
    [ADMIN, { actor: 'admin', scopes: ['read', 'operate', 'admin'], instanceIds: null }],
    [SCOPED, { actor: 'scoped', scopes: ['read', 'operate'], instanceIds: [] }],
    [READONLY, { actor: 'readonly', scopes: ['read'], instanceIds: null }],
  ]);
  const tokenStore = {
    verify(header) {
      if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
      return sessions.get(header.slice(7).trim()) ?? null;
    },
    hasScope(session, scope) {
      return session.scopes.includes(scope);
    },
  };

  const consoleCalls = [];
  const processManager = {
    playerRoster(instanceId) {
      const players = [instances.get(instanceId).name];
      return { players, online: 1, max: 20, reason: null, sampledAtMs: 0 };
    },
    writeConsole(instanceId, command, { actor }) {
      consoleCalls.push({ instanceId, command, actor });
      return { accepted: true };
    },
  };

  const instanceLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'test' });
  const operations = new OperationService({ db, bus, audit });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks });
  const app = createApp({
    config,
    bus,
    services: { instances, audit, runtimes, bindings, instanceService, javaService, processManager, instanceLocks, coreReceipts, operations },
    tokenStore,
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  ctx = { dir, db, app, operations, sessions, consoleCalls, base: `http://127.0.0.1:${app.server.address().port}` };
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function json(res) {
  return { status: res.status, headers: res.headers, body: await res.json() };
}

async function create(body) {
  return json(await fetch(`${ctx.base}/api/v1/instances`, { method: 'POST', headers: AUTH_ADMIN, body: JSON.stringify(body) }));
}

test('scoped operators cannot allocate new instances', async () => {
  const response = await fetch(ctx.base + '/api/v1/instances', {
    method: 'POST', headers: AUTH_SCOPED, body: JSON.stringify({ name: 'Outside scope', core: 'vanilla', mcVersion: '1.20.4' }),
  });
  assert.equal(response.status, 403);
  const list = await json(await fetch(ctx.base + '/api/v1/instances', { headers: AUTH_ADMIN }));
  assert.ok(list.body.items.every(instance => instance.name !== 'Outside scope'));
});

async function readSse(headers, predicate, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text = '';
  try {
    const res = await fetch(`${ctx.base}/api/v1/events`, { headers, signal: controller.signal });
    if (res.status !== 200) return { status: res.status, text };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (!predicate(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return { status: res.status, text };
  } catch (error) {
    if (text) return { status: 200, text };
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test('meta requires read scope; health is minimal and carries app identity + security headers', async () => {
  const noAuth = await json(await fetch(`${ctx.base}/api/v1/meta`));
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.body.error.code, 'UNAUTHORIZED');

  const health = await json(await fetch(`${ctx.base}/health`));
  assert.equal(health.status, 200);
  assert.equal(health.body.app, 'mc001-backend');
  assert.equal(health.body.pid, undefined);
  assert.equal(health.body.node, undefined);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');

  const roMeta = await json(await fetch(`${ctx.base}/api/v1/meta`, { headers: AUTH_RO }));
  assert.equal(roMeta.status, 200);
  assert.equal(roMeta.body.capabilities.remote, false);
});

test('read-only sessions cannot mutate; scoped sessions cannot touch other instances', async () => {
  const a = await create({ name: 'A', mcVersion: '1.21.4', core: 'paper', port: 31901 });
  const b = await create({ name: 'B', mcVersion: '1.21.4', core: 'paper', port: 31902 });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  const idA = a.body.instance.id;
  const idB = b.body.instance.id;
  ctx.sessions.get(SCOPED).instanceIds = [idA];

  const deniedCreate = await json(
    await fetch(`${ctx.base}/api/v1/instances`, {
      method: 'POST',
      headers: AUTH_RO,
      body: JSON.stringify({ name: 'ro', mcVersion: '1.21.4', core: 'vanilla' }),
    }),
  );
  assert.equal(deniedCreate.status, 403);
  assert.equal(deniedCreate.body.error.code, 'FORBIDDEN');

  const list = await json(await fetch(`${ctx.base}/api/v1/instances`, { headers: AUTH_SCOPED }));
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].id, idA);

  for (const [method, suffix, body] of [
    ['GET', '', null],
    ['POST', '/preflight', {}],
    ['GET', '/java-binding', null],
    ['PUT', '/java-binding', { runtimeId: 'x', confirm: true }],
  ]) {
    const res = await json(
      await fetch(`${ctx.base}/api/v1/instances/${idB}${suffix}`, {
        method,
        headers: AUTH_SCOPED,
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    assert.equal(res.status, 403, `${method} ${suffix}`);
    assert.equal(res.body.error.code, 'INSTANCE_FORBIDDEN');
  }

  const own = await json(await fetch(`${ctx.base}/api/v1/instances/${idA}`, { headers: AUTH_SCOPED }));
  assert.equal(own.status, 200);
});

test('SSE does not leak other instances to a scoped session; global events are hidden', async () => {
  const sessions = ctx.sessions;
  const a = await create({ name: 'SSE-A', mcVersion: '1.21.4', core: 'fabric', port: 31903 });
  const idA = a.body.instance.id;
  sessions.get(SCOPED).instanceIds.push(idA);

  // Stream opened before B is created; B's event must be filtered out.
  const leaked = await readSse(AUTH_SCOPED, (text) => text.includes('SSE-B'), 400);
  assert.equal(leaked.text.includes('SSE-B'), false);

  const live = readSse(AUTH_SCOPED, (text) => text.includes('SSE-A'));
  await new Promise((r) => setTimeout(r, 100));
  const b = await create({ name: 'SSE-B', mcVersion: '1.21.4', core: 'fabric', port: 31904 });
  assert.equal(b.status, 201);
  const a2 = await create({ name: 'SSE-A', mcVersion: '1.21.4', core: 'fabric', port: 31905 });
  assert.equal(a2.status, 201);
  const result = await live;
  assert.match(result.text, /event: instance\.created/);
  assert.equal(result.text.includes('SSE-B'), false);
});

test('SSE connections are capped per session', async () => {
  const first = readSse(AUTH_SCOPED, () => false, 1500);
  const second = readSse(AUTH_SCOPED, () => false, 1500);
  await new Promise((r) => setTimeout(r, 200));
  const third = await fetch(`${ctx.base}/api/v1/events`, { headers: AUTH_SCOPED });
  assert.equal(third.status, 429);
  const body = await third.json();
  assert.equal(body.error.code, 'SSE_CONNECTION_LIMIT');
  await first;
  await second;
});

test('missing Authorization is 401 and never rate limits; a valid token always works', async () => {
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${ctx.base}/api/v1/instances`);
    assert.equal(r.status, 401);
  }
  const ok = await fetch(`${ctx.base}/api/v1/instances`, { headers: AUTH_ADMIN });
  assert.equal(ok.status, 200);
});

test('repeated invalid credentials are rate limited, but success resets the window', async () => {
  let lastStatus = 0;
  let lastBody;
  for (let i = 0; i < 7; i++) {
    const r = await fetch(`${ctx.base}/api/v1/instances`, { headers: auth('00'.repeat(32)) });
    lastStatus = r.status;
    lastBody = await r.json();
  }
  assert.equal(lastStatus, 429);
  assert.equal(lastBody.error.code, 'AUTH_RATE_LIMITED');
  const reset = await fetch(`${ctx.base}/api/v1/instances`, { headers: AUTH_ADMIN });
  assert.equal(reset.status, 200);
  const invalidAgain = await fetch(`${ctx.base}/api/v1/instances`, { headers: auth('00'.repeat(32)) });
  assert.equal(invalidAgain.status, 401, 'success reset the failure window');
});

test('unknown or over-long paths do not match handlers', async () => {
  const extra = await json(await fetch(`${ctx.base}/api/v1/instances/x/java-binding/extra`, { headers: AUTH_ADMIN }));
  assert.equal(extra.status, 404);
  const junk = await json(await fetch(`${ctx.base}/api/v1/runtimes/x/y`, { headers: AUTH_ADMIN }));
  assert.equal(junk.status, 404);
});

test('player read and command dispatch follow read, operate and exact instance access', async () => {
  const { body: { instance: a } } = await create({ name: 'RosterA', mcVersion: '1.20.4', core: 'vanilla' });
  const { body: { instance: b } } = await create({ name: 'RosterB', mcVersion: '1.20.4', core: 'vanilla' });
  ctx.sessions.get(SCOPED).instanceIds = [a.id];
  const roster = async (id, headers, body) => json(await fetch(`${ctx.base}/api/v1/instances/${id}/players`,
    { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined }));
  const view = await roster(a.id, AUTH_RO);
  assert.equal(view.status, 200);
  assert.equal(view.body.canOperate, false);
  assert.deepEqual(view.body.players, ['RosterA']);
  assert.equal((await roster(a.id, AUTH_SCOPED)).body.canOperate, true);
  assert.equal((await roster(b.id, AUTH_SCOPED)).status, 403);
  assert.equal((await roster(b.id, AUTH_SCOPED, { action: 'op', player: 'Bob' })).status, 403);
  assert.equal((await roster(a.id, AUTH_RO, { action: 'op', player: 'Bob' })).status, 403);
  assert.equal((await roster(a.id, AUTH_SCOPED, { action: 'ban', player: '@a' })).status, 400);
  assert.deepEqual(ctx.consoleCalls, []);
  assert.deepEqual((await roster(a.id, AUTH_SCOPED, { action: 'ban', player: 'Bob', reason: 'fixture only' })).body,
    { accepted: true });
  assert.deepEqual(ctx.consoleCalls, [{ instanceId: a.id, command: 'ban Bob fixture only', actor: 'scoped' }]);
});

test('cloning and target lookup require an unrestricted administrator even with source access', async () => {
  const { id } = (await create({ name: 'clone-source', core: 'vanilla', mcVersion: '1.20.4' })).body.instance;
  const endpoint = ctx.base + '/api/v1/instances/' + id + '/clone';
  const attemptId = randomUUID();
  const post = headers => fetch(endpoint, { headers, method: 'POST', body: JSON.stringify({ name: 'copy', attemptId }) });
  const limited = 'd4'.repeat(32);
  ctx.sessions.set(limited, { actor: 'restricted', scopes: ['read', 'admin', 'operate'], instanceIds: [id] });
  const headers = auth(limited);
  const noRead = 'e5'.repeat(32);
  const noOperate = 'f6'.repeat(32);
  ctx.sessions.set(noRead, { actor: 'no-read', scopes: ['admin', 'operate'], instanceIds: null });
  ctx.sessions.set(noOperate, { actor: 'no-operate', scopes: ['admin', 'read'], instanceIds: null });
  for (const h of [headers, auth(noRead), auth(noOperate), AUTH_SCOPED, AUTH_RO]) assert.equal((await post(h)).status, 403);
  const capabilities = await json(await fetch(ctx.base + '/api/v1/meta', { headers }));
  assert.equal(capabilities.body.capabilities.instances.create, false);
  assert.equal(capabilities.body.canCloneInstance, false);
  assert.equal(capabilities.body.capabilities.core.managedLoaderClone, process.platform === 'darwin');
  const adminMeta = await json(await fetch(ctx.base + '/api/v1/meta', { headers: AUTH_ADMIN }));
  assert.equal(adminMeta.body.canCloneInstance, true);
  assert.equal(adminMeta.body.capabilities.core.managedLoaderClone, process.platform === 'darwin');
  const response = await json(await post(AUTH_ADMIN));
  assert.equal(response.status, 202);
  const op = response.body.operation;
  await ctx.operations.whenSettled(op.id);
  const poll = endpoint + '?attemptId=' + attemptId;
  assert.equal((await fetch(poll, { headers })).status, 403);
  assert.equal((await fetch(ctx.base + '/api/v1/operations/' + op.id, { headers })).status, 403);
  assert.equal((await fetch(ctx.base + '/api/v1/operations/' + op.id + '/cancel', { method: 'POST', headers })).status, 403);
  const completed = (await json(await fetch(poll, { headers: AUTH_ADMIN }))).body.operation;
  assert.equal(completed.state, 'succeeded');
  assert.notEqual(completed.result.instanceId, id);
  assert.equal((await json(await post(AUTH_ADMIN))).body.operation.id, op.id);
});

test('loader clones check unrestricted access before disclosing installation or world requirements', async t => {
  const { id } = (await create({ name: 'Loader without a receipt', core: 'forge', mcVersion: '1.20.1' })).body.instance;
  const limited = randomUUID();
  ctx.sessions.set(limited, { actor: 'limited', scopes: ['read', 'admin', 'operate'], instanceIds: [id] });
  t.after(() => ctx.sessions.delete(limited));
  for (const copyWorld of [false, true]) {
    const post = headers => fetch(ctx.base + '/api/v1/instances/' + id + '/clone', {
      method: 'POST', headers, body: JSON.stringify({ name: 'blocked', attemptId: randomUUID(), copyWorld }),
    });
    assert.equal((await post(auth(limited))).status, 403);
    const response = await json(await post(AUTH_ADMIN));
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, 'CLONE_SOURCE_INVALID');
  }
  assert.equal(ctx.db.prepare('SELECT 1 FROM instance_clone WHERE source_id=?').get(id), undefined);
});

test('renaming is instance-scoped, conditional and atomic without touching server data or history', async t => {
  const { instance: a } = (await create({ name: 'Rename A', core: 'vanilla', mcVersion: '1.21.4' })).body;
  const { instance: b } = (await create({ name: 'Café', core: 'vanilla', mcVersion: '1.21.4' })).body;
  const endpoint = id => ctx.base + '/api/v1/instances/' + id;
  const operator = randomUUID();
  ctx.sessions.set(operator, { actor: 'one', scopes: ['read', 'operate'], instanceIds: [a.id] });
  t.after(() => ctx.sessions.delete(operator));
  const rename = async (id, name, tag, headers = AUTH_ADMIN, extra = {}) => json(await fetch(endpoint(id), {
    method: 'PATCH', headers: { ...headers, ...(tag ? { 'if-match': tag } : {}) },
    body: JSON.stringify({ name, ...extra }),
  }));
  const read = async id => (await json(await fetch(endpoint(id), { headers: AUTH_ADMIN }))).body.instance;
  assert.equal((await rename(b.id, 'Forbidden', b.nameEtag, auth(operator))).status, 403);
  assert.equal((await rename(a.id, 'Forbidden', a.nameEtag, AUTH_RO)).status, 403);
  assert.equal((await json(await fetch(ctx.base + '/api/v1/meta', { headers: AUTH_RO }))).body.canRenameInstance, false);
  assert.equal((await json(await fetch(ctx.base + '/api/v1/meta', { headers: auth(operator) }))).body.canRenameInstance, true);
  assert.equal((await rename(a.id, 'New')).status, 412);
  assert.equal((await rename(a.id, 'New', b.nameEtag)).status, 412);
  for (const name of [' ', 'x'.repeat(81), 'x\ny', 'x\u202ey', 17]) {
    assert.equal((await rename(a.id, name, a.nameEtag)).status, 400);
  }
  assert.equal((await rename(a.id, 'New', a.nameEtag, AUTH_ADMIN, { rootDir: '/tmp' })).status, 400);
  const duplicate = await rename(a.id, ' CAFE\u0301 ', a.nameEtag);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.details.code, 'INSTANCE_NAME_TAKEN');
  assert.equal(JSON.stringify(duplicate.body).includes(b.id), false);
  const root = a.isolation.rootDir;
  const save = path.join(root, 'world', 'level.dat');
  fs.writeFileSync(save, 'fixture world');
  const files = fs.readdirSync(root);
  const original = fs.statSync(root);
  const row = () => ctx.db.prepare('SELECT * FROM instance WHERE id=?').get(a.id);
  ctx.db.prepare("UPDATE instance SET state='running' WHERE id=?").run(a.id);
  const before = row();
  const winners = await Promise.all(['新名称', '另一个名称'].map(n => rename(a.id, n, a.nameEtag, auth(operator))));
  assert.deepEqual(winners.map(r => r.status).sort(), [200, 412]);
  const next = winners.find(r => r.status === 200).body.instance;
  assert.equal(next.id, a.id);
  assert.equal(next.state, 'running');
  assert.deepEqual({ ...row() }, { ...before, name: next.name, name_revision: 1, updated_at_ms: next.updatedAtMs });
  assert.equal((await rename(a.id, a.name, next.nameEtag)).status, 200);
  assert.equal((await rename(a.id, 'Stale', a.nameEtag)).status, 412);
  const after = await read(a.id);
  assert.notEqual(after.nameEtag, a.nameEtag);
  assert.equal(after.name, a.name);
  assert.deepEqual(await read(b.id), b);
  assert.equal(fs.statSync(root).ino, original.ino);
  assert.deepEqual(fs.readdirSync(root), files);
  assert.equal(fs.readFileSync(save, 'utf8'), 'fixture world');
  assert.deepEqual(ctx.db.prepare('SELECT action FROM audit_log WHERE instance_id=? ORDER BY rowid').all(a.id)
    .map(row => row.action), ['instance.create', 'instance.rename', 'instance.rename']);
  ctx.db.prepare("UPDATE instance SET state='stopped' WHERE id=?").run(a.id);
});

test('renames racing from separate instances cannot both take the same display name', async () => {
  const pair = await Promise.all(['one', 'two'].map(name => create({ name, core: 'vanilla', mcVersion: '1.21.4' })));
  const results = await Promise.all(pair.map(({ body: { instance } }) => fetch(ctx.base + '/api/v1/instances/' + instance.id, {
    method: 'PATCH', headers: { ...AUTH_ADMIN, 'if-match': instance.nameEtag }, body: JSON.stringify({ name: 'same destination' }),
  })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
});
