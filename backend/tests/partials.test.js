import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { ALL_SCOPES, generateToken } from '../auth/token.js';
import { ERRORS } from '../core/errors.js';
import { openDatabase } from '../db/database.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { TransferCenter } from '../sources/transfer-center.mjs';

const id = 'ab01'.repeat(16);
const list = '/partials';
const remove = list + '/' + id;
const sampledAtMs = 1790000000000;
const item = { id, kind: 'core.library.download', label: 'Minecraft 26.3', bytes: 4096, total: 8192,
  lastWriteMs: sampledAtMs - 1000, expiresAtMs: sampledAtMs - 1000 + 86400000 };
const legacy = { ...item, id: '0'.repeat(64), kind: null, label: null };
const origin = 'https://paired.example';
const internal = { key: 'private-key', instanceId: 'private-id', etag: 'private-etag',
  url: 'https://private.example/file', path: '/private/file', token: 'private-token' };

async function fixture(t) {
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const admin = generateToken();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  function pair(scopes = ALL_SCOPES, instanceIds = null) {
    const { code } = tokenStore.createPairingCode({ scopes, instanceIds });
    return tokenStore.redeem({ code });
  }
  const calls = [];
  const center = {
    available: true, list: () => [], preferences: () => ({ parallelism: 2, limitKiBps: 0 }),
    async listPartials(...args) {
      calls.push(['list', ...args]);
      return { items: [{ ...item, ...internal }, { ...legacy, kind: undefined, label: undefined }], sampledAtMs, ...internal };
    },
    async removePartial(key, authorize) {
      calls.push(['remove', key]);
      if (key !== id) throw ERRORS.CONFLICT('断点已变更或正在使用');
      authorize();
      calls.push(['commit', key]);
      return { removed: true, ...internal };
    },
  };
  const services = { operations: { transfers: center } };
  const errors = [];
  const { server } = createApp({
    config: { remoteEnabled: true, remoteOrigins: [origin], limits: { authFailuresPerMinute: 100 } },
    bus: new EventBus(), services, tokenStore, logger: { error: (...args) => errors.push(args) },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    assert.deepEqual(errors, []);
  });
  async function call(token, suffix, method = 'GET', headers = {}, body) {
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path: '/api/v1/transfers' + suffix,
      headers: { ...(token && { authorization: 'Bearer ' + token }), ...headers } });
    const response = once(req, 'response');
    req.end(body);
    const [res] = await response;
    let text = '';
    res.setEncoding('utf8');
    for await (const chunk of res) text += chunk;
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    assert.doesNotMatch(text, /private/);
    const result = JSON.parse(text);
    if (res.statusCode >= 400) assert.equal(result.error.requestId, res.headers['x-request-id']);
    return { status: res.statusCode, body: result };
  }
  return { admin, tokenStore, db, pair, call, calls, center, services };
}

const extend = remove + '/extend';
const json = { 'content-type': 'application/json' };
const seven = 7 * 86400000;

test('only local administrators can extend and listings expose the deadline, never the private checkpoint', async t => {
  const { call, admin, pair, center, calls } = await fixture(t);
  const remote = pair().token;
  const newExpiry = Date.now() + seven - 5000;
  const submit = (token, headers = {}) => call(token, extend, 'POST', { ...json, ...headers }, '{"days":7}');
  assert.equal((await submit(admin)).status, 404);
  assert.equal((await call(admin, list)).body.canExtend, undefined);
  center.extendPartial = (key, permit) => {
    permit();
    calls.push(['extend', key]);
    return { extended: true, expiresAtMs: newExpiry, ...internal };
  };
  assert.equal((await call(admin, list)).body.canExtend, true);
  for (const token of [remote, pair(['read']).token, pair(ALL_SCOPES, ['A']).token]) {
    assert.equal((await submit(token)).status, 403);
  }
  for (const headers of [{ origin }, { 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'host=localhost' }]) {
    assert.equal((await submit(admin, headers)).status, 403);
    assert.equal((await call(admin, list, 'GET', headers)).body.canExtend, undefined);
  }
  assert.deepEqual(await submit(admin), { status: 200, body: { extended: true, expiresAtMs: newExpiry } });
  assert.deepEqual(calls.filter(row => row[0] === 'extend'), [['extend', id]]);
  const kept = { ...item, extended: true, expiresAtMs: item.lastWriteMs + seven };
  center.listPartials = async () => ({ items: [{ ...kept, ...internal }], sampledAtMs });
  for (const token of [admin, remote]) {
    const res = (await call(token, list)).body;
    assert.deepEqual(res.items, [kept]);
    assert.equal(res.canExtend, token === admin ? true : undefined);
  }
});

test('an extension is a fixed duration, cannot carry extra data, and checks authority before commit', async t => {
  const { admin, services, center, call } = await fixture(t);
  let applied = 0;
  center.extendPartial = (_key, permit) => { permit(); applied++; };
  for (const suffix of [extend + '?days=7', extend + '/', extend + '/more', '/partials/bad/extend']) {
    assert.equal((await call(admin, suffix, 'POST', json, '{"days":7}')).status, 400);
  }
  // Encoded route names never match a POST handler.
  assert.equal((await call(admin, extend.replace('extend', '%65xtend'), 'POST', json, '{"days":7}')).status, 405);
  for (const method of ['GET', 'DELETE', 'PUT']) assert.equal((await call(admin, extend, method)).status, 405);
  for (const bad of ['{}', '[]', 'null', '{"days":8}', '{"days":"7"}', '{"days":7,"extra":1}',
    '{"days":1,"days":7}', '{"days":7,"days":7}', '{"days":7,"__proto__":null}']) {
    assert.equal((await call(admin, extend, 'POST', json, bad)).status, 400);
  }
  assert.equal((await call(admin, extend, 'POST', json, ' '.repeat(65))).status, 413);
  for (const headers of [ { ...json, 'content-encoding': 'gzip' }, { 'content-type': 'text/plain' } ]) {
    assert.equal((await call(admin, extend, 'POST', headers, '{"days":7}')).status, 400);
  }
  center.extendPartial = async (_key, permit) => {
    await Promise.resolve();
    services.operations.transfers = { ...center };
    permit();
    applied++;
  };
  assert.equal((await call(admin, extend, 'POST', json, '{"days":7}')).status, 409);
  assert.equal(applied, 0);
  services.operations.transfers = center;
  center.extendPartial = () => { throw new Error('private path'); };
  assert.equal((await call(admin, extend, 'POST', json, '{"days":7}')).status, 409);
});

test('a real partial keeps its original write time and can still be removed after a seven-day extension and restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-kept-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { admin, call, services } = await fixture(t);
  async function boot() {
    const current = new TransferCenter(root);
    await current.initialize();
    services.operations.transfers = current;
    return current;
  }
  const current = await boot();
  const key = 'c7'.repeat(32);
  const part = join(current.store.root, key + '.part');
  const slot = await current.store.reserve(key);
  await writeFile(part, Buffer.alloc(6144, 42), { mode: 0o600 });
  const size = 16 * 1024 * 1024;
  await slot.checkpoint({ tag: '"private"', size, parts: [{ start: 0, next: 6144, end: size }] });
  slot.release();
  const latest = async () => (await call(admin, list)).body.items[0];
  const old = await latest();
  const path = row => list + '/' + row.id;
  const keep = row => call(admin, path(row) + '/extend', 'POST', json, '{"days":7}');
  assert.equal(old.expiresAtMs, old.lastWriteMs + 86400000);
  const held = await current.store.reserve(key);
  assert.equal((await keep(old)).status, 409);
  held.release();
  const expected = old.lastWriteMs + seven;
  assert.deepEqual(await keep(old), { status: 200, body: { extended: true, expiresAtMs: expected } });
  assert.equal((await keep(old)).status, 409);
  assert.equal((await call(admin, path(old), 'DELETE')).status, 409);
  const kept = await latest();
  assert.notEqual(kept.id, old.id);
  assert.deepEqual(kept, { ...old, id: kept.id, extended: true, expiresAtMs: expected });
  assert.equal((await keep(kept)).status, 409);
  await boot();
  const cold = await latest();
  assert.notEqual(cold.id, kept.id);
  assert.deepEqual(cold, { ...kept, id: cold.id });
  assert.deepEqual(await readFile(part), Buffer.alloc(6144, 42));
  assert.equal((await call(admin, path(cold), 'DELETE')).status, 200);
  assert.equal(await latest(), undefined);
});

test('HTTP cleanup respects real transfer leases, a changed checkpoint and a fresh daemon identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-checkpoint-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { admin, services, call, pair } = await fixture(t);
  const key = 'c1'.repeat(32);
  const total = 16 * 1024 * 1024;
  const open = async () => {
    const center = new TransferCenter(root);
    await center.initialize();
    services.operations.transfers = center;
    return center;
  };
  const first = await open();
  await first.configure({ limitKiBps: 768 });
  const part = join(first.store.root, key + '.part');
  const marker = join(first.store.root, key + '.json');
  const save = async (reservation, n) => {
    await writeFile(part, Buffer.alloc(n), { mode: 0o600 });
    await reservation.checkpoint({ tag: '"private"', size: total, parts: [{ start: 0, next: n, end: total }] });
    reservation.release();
  };
  const latest = async () => (await call(admin, list)).body.items;
  await save(await first.store.reserve(key), 4096);
  const [before] = await latest();
  const { availableBytes } = (await call(admin, list)).body;
  assert.ok(Number.isSafeInteger(availableBytes) && availableBytes >= 0);
  assert.equal(before.bytes, 4096);
  assert.notEqual(before.id, key);
  const current = await open();
  const [candidate] = await latest();
  assert.notEqual(candidate.id, before.id);
  const url = entry => list + '/' + entry.id;
  assert.equal((await call(admin, url(before), 'DELETE')).status, 409);
  const lease = await current.store.reserve(key);
  assert.deepEqual(await latest(), []);
  assert.equal((await call(admin, url(candidate), 'DELETE')).status, 409);
  assert.equal((await lease.load()).parts[0].next, 4096);
  await save(lease, 6144);
  assert.equal((await call(admin, url(candidate), 'DELETE')).status, 409);
  const [fresh] = await latest();
  assert.equal(fresh.bytes, 6144);
  assert.equal((await call(pair(['read']).token, url(fresh), 'DELETE')).status, 403);
  assert.equal((await readFile(part)).length, 6144);
  const removed = await call(admin, url(fresh), 'DELETE');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  assert.deepEqual(await latest(), []);
  for (const name of [part, marker]) await assert.rejects(readFile(name), { code: 'ENOENT' });
  assert.equal((await call(admin, '')).body.limitKiBps, 768);
});

test('normal polling only advertises the capability; explicit requests return just public fields', async t => {
  const { admin, call, calls, pair } = await fixture(t);
  const remote = pair().token;
  for (const token of [admin, remote]) {
    const { body } = await call(token, '');
    assert.equal(body.canConfigure, true);
    assert.equal(body.canManagePartials, true);
    assert.deepEqual(body.items, []);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await call(remote, list, 'GET', { origin }), { status: 200, body: { items: [item, legacy], sampledAtMs } });
  assert.deepEqual(await call(admin, remove, 'DELETE', { 'content-type': 'application/json', 'content-length': '0' }),
    { status: 200, body: { removed: true } });
  assert.deepEqual(calls, [['list'], ['remove', id], ['commit', id]]);
});

test('all three scopes and unrestricted access are required before consulting the center', async t => {
  const { pair, call, calls, admin } = await fixture(t);
  for (const session of [pair(['read']), ...ALL_SCOPES.map(skip => pair(ALL_SCOPES.filter(s => s !== skip))),
    pair(ALL_SCOPES, ['one']), pair(ALL_SCOPES, [])]) {
    const regular = await call(session.token, '');
    assert.equal(regular.status, session.scopes.includes('read') ? 200 : 403);
    assert.equal(Object.hasOwn(regular.body, 'canManagePartials'), false);
    assert.equal((await call(session.token, list)).status, 403);
    assert.equal((await call(session.token, remove, 'DELETE')).status, 403);
  }
  for (const [suffix, method] of [[list, 'GET'], [remove, 'DELETE']]) {
    for (const token of [null, generateToken()]) assert.equal((await call(token, suffix, method)).status, 401);
    for (const headers of [{ origin: 'https://other.example' }, { host: 'other.example' }]) {
      assert.equal((await call(admin, suffix, method, headers)).status, 403);
    }
  }
  assert.deepEqual(calls, []);
});

test('no request body, query, noncanonical ID or replay action reaches storage', async t => {
  const { admin, call, calls } = await fixture(t);
  for (const suffix of [list, list + '/', remove + '/', remove + '/resume', list + '//' + id, list + '/%2f' + id,
    list + '/' + id.toUpperCase(), remove.slice(0, -1), remove + '0', list + '/' + 'z'.repeat(64)]) {
    assert.equal((await call(admin, suffix, 'DELETE')).status, 400);
  }
  for (const [suffix, method] of [[list, 'GET'], [remove, 'DELETE']]) {
    assert.equal((await call(admin, suffix + '?url=invalid', method)).status, 400);
    assert.equal((await call(admin, suffix, 'POST')).status, 405);
    assert.equal((await call(admin, suffix, method, { 'content-length': 2, 'content-type': 'application/json' }, '{}')).status, 400);
    assert.equal((await call(admin, suffix, method, { 'transfer-encoding': 'chunked' }, 'x')).status, 400);
  }
  assert.deepEqual(calls, []);
});

test('the administrator sees zero valid bytes but never invalid or private space estimates', async t => {
  const { admin, call, center } = await fixture(t);
  const read = center.listPartials;
  for (const n of [0, 123, -1, 1.25, NaN, '1234', {}, 2 ** 54, null]) {
    center.listPartials = async () => ({ ...await read(), availableBytes: n });
    const { body, status } = await call(admin, list);
    assert.equal(status, 200);
    assert.deepEqual(body, { items: [item, legacy], sampledAtMs,
      ...([0, 123].includes(n) && { availableBytes: n }) });
  }
});

test('list publication and each synchronous commit check the current identity, roles and scope', async t => {
  const { pair, call, db, center, tokenStore } = await fixture(t);
  const originalList = center.listPartials;
  const actions = [
    [401, sid => tokenStore.revoke(sid)],
    [401, sid => db.prepare('UPDATE auth_session SET expires_at_ms = ? WHERE id = ?').run(Date.now(), sid)],
    [403, sid => db.prepare('UPDATE auth_session SET instance_ids_json = ? WHERE id = ?').run('["one"]', sid)],
    [403, sid => db.prepare('UPDATE auth_session SET id = ? WHERE id = ?').run('changed-' + sid, sid)],
    ...ALL_SCOPES.map(skip => [403, sid => db.prepare('UPDATE auth_session SET scopes_json = ? WHERE id = ?')
      .run(JSON.stringify(ALL_SCOPES.filter(s => s !== skip)), sid)]),
  ];
  for (const [expected, change] of actions) {
    const reader = pair();
    center.listPartials = async () => {
      const result = await originalList();
      result.availableBytes = 1024;
      change(reader.sessionId);
      return result;
    };
    const response = await call(reader.token, list);
    assert.equal(response.status, expected);
    assert.doesNotMatch(JSON.stringify(response.body), /items|sampledAtMs|availableBytes|Minecraft/);
    const writer = pair();
    let committed = false;
    center.removePartial = async (key, authorize) => {
      authorize();
      await Promise.resolve();
      change(writer.sessionId);
      authorize();
      committed = true;
      return { removed: true };
    };
    assert.equal((await call(writer.token, remove, 'DELETE', { origin })).status, expected);
    assert.equal(committed, false);
  }
});

test('stale IDs conflict without a fallback; raw disk errors do not expose or log a cache path', async t => {
  const { admin, center, call, calls } = await fixture(t);
  const stale = await call(admin, list + '/' + legacy.id, 'DELETE');
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'CONFLICT');
  assert.deepEqual(calls, [['remove', legacy.id]]);
  center.listPartials = center.removePartial = async () => { throw new Error(internal.path); };
  assert.equal((await call(admin, list)).status, 500);
  assert.equal((await call(admin, remove, 'DELETE')).status, 500);
});

test('disabling or replacing the transfer center in flight blocks disclosure and deletion', async t => {
  const { admin, center, call, services } = await fixture(t);
  const original = center.listPartials;
  center.listPartials = async () => {
    const result = await original();
    center.available = false;
    return result;
  };
  const response = await call(admin, list);
  assert.equal(response.status, 409);
  assert.equal(Object.hasOwn(response.body, 'items'), false);
  center.available = true;
  let committed = false;
  center.removePartial = async (key, authorize) => {
    services.operations.transfers = { ...center };
    authorize();
    committed = true;
    return { removed: true };
  };
  assert.equal((await call(admin, remove, 'DELETE')).status, 409);
  assert.equal(committed, false);
});

test('legacy, disabled and missing centers do not advertise or invoke partial management', async t => {
  const { admin, call, center, calls, services } = await fixture(t);
  for (const override of [{ available: false }, { listPartials: undefined }, { removePartial: undefined }]) {
    services.operations.transfers = { ...center, ...override };
    const normal = await call(admin, '');
    assert.equal(normal.status, 200);
    assert.equal(normal.body.canConfigure, true);
    assert.equal(Object.hasOwn(normal.body, 'canManagePartials'), false);
    assert.equal((await call(admin, list)).status, 404);
    assert.equal((await call(admin, remove, 'DELETE')).status, 404);
  }
  delete services.operations.transfers;
  assert.equal((await call(admin, list)).status, 404);
  assert.equal((await call(admin, remove, 'DELETE')).status, 404);
  assert.deepEqual(calls, []);
});
