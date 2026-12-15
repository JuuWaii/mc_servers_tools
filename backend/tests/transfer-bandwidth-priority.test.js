import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { generateToken } from '../auth/token.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { createApp } from '../server/app.js';

// The HTTP boundary uses real local and paired credentials. Keep the active
// queue deterministic so that permissions can change during body reads.
async function setup(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'blockisle-share-'));
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const admin = generateToken();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const row = { id: randomUUID(), kind: 'runtime.library.install', instanceId: null,
    state: 'downloading', pausable: true, connections: 4, cancellable: true };
  const calls = [];
  let offer = { revision: 81, preferred: false };
  const center = {
    list: () => [row],
    preferences: () => ({ limitKiBps: 2048, effectiveLimitKiBps: 2048 }),
    bandwidthOffer(id) { assert.equal(id, row.id); return { ...offer, private: 'hidden' }; },
    setBandwidthPriority(id, revision, preferred) {
      assert.equal(revision, offer.revision);
      calls.push({ id, revision, preferred });
      offer = { revision: revision + 1, preferred };
    },
  };
  const services = { operations: { transfers: center }, instances: { get: () => null } };
  const config = { ...loadConfig({ MC001_DATA_DIR: dataDir }), remoteEnabled: true, remoteOrigins: ['https://remote.invalid'] };
  const { server } = createApp({ config, tokenStore, services, staticDir: dataDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/transfers';
  const suffix = '/' + row.id + '/bandwidth-priority';
  async function send(body, expected = 200, { token = admin, path = suffix, method = 'POST', headers } = {}) {
    const r = await fetch(base + path, { method, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body) });
    if (path === suffix) assert.equal(r.headers.get('access-control-allow-origin'), null);
    const data = await r.json();
    assert.equal(r.status, expected, data?.error?.code);
    assert(!JSON.stringify(data).includes('hidden'));
    return data;
  }
  const list = opts => send(undefined, 200, { ...opts, method: 'GET', path: '' });
  return { tokenStore, row, center, calls, send, list, suffix, services };
}

const prefer = { revision: 81, preferred: true };

test('temporary bandwidth preference is a strict, reversible, revision-bound local action', async t => {
  const { row, send, list, calls } = await setup(t);
  assert.deepEqual((await list()).items[0].bandwidthPreference, { revision: 81, preferred: false });
  await send({ ...prefer, preferred: false }, 409);
  assert.deepEqual(await send(prefer), { ok: true });
  await send(prefer, 409);
  await send({ revision: 82, preferred: true }, 409);
  assert.deepEqual((await list()).items[0].bandwidthPreference, { revision: 82, preferred: true });
  await send({ revision: 82, preferred: false });
  assert.deepEqual(calls, [{ id: row.id, ...prefer }, { id: row.id, revision: 82, preferred: false }]);
});

test('paired sessions and forwarded requests cannot see or change a file share', async t => {
  const { tokenStore, send, list, calls } = await setup(t);
  const pair = (scopes, instanceIds = null) => tokenStore.redeem(tokenStore.createPairingCode({ scopes, instanceIds })).token;
  const full = ['read', 'operate', 'admin'];
  for (const opts of [{ token: pair(full) }, { token: pair(full, [randomUUID()]) }, { token: pair(['read', 'admin']) },
    { token: pair(['read', 'operate']) }, { headers: { 'X-Forwarded-For': '127.0.0.1' } },
    { headers: { origin: 'https://remote.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } }]) {
    assert(!(await list(opts)).items.some(i => i.bandwidthPreference));
    await send(prefer, 403, opts);
  }
  await send(prefer, 401, { token: null });
  assert.deepEqual(calls, []);
});

test('file selection never accepts new fields, duplicate keys, wrong verbs, aliases or stale tasks', async t => {
  const { row, center, calls, send, list, suffix } = await setup(t);
  for (const invalid of [{}, null, [prefer], { ...prefer, weight: 100 }, { ...prefer, preferred: 'true' },
    { ...prefer, revision: 0 }, { ...prefer, revision: 1.1 }, { ...prefer, revision: Number.MAX_SAFE_INTEGER + 1 },
    '{"revision":1,"revision":81,"preferred":true}', '{"revision":81,"preferred":1,"preferred":true}']) {
    await send(invalid, 400);
  }
  await send(prefer, 400, { path: suffix + '?mode=save' });
  await send(prefer, 400, { path: suffix + '/extra' });
  await send(prefer, 400, { headers: { 'Content-Encoding': 'gzip' } });
  await send(undefined, 405, { method: 'GET' });
  await send(prefer, 404, { path: '/' + randomUUID() + '/bandwidth-priority' });
  const original = { ...row };
  for (const fields of [{ connections: 0 }, { state: 'paused' }, { state: 'retrying' }, { pausable: false },
    { state: 'queued' }, { kind: 'import.commit' }, { pack: {} }, { files: {} }, { libraries: {} }]) {
    Object.assign(row, fields);
    assert.equal((await list()).items[0].bandwidthPreference, undefined);
    await send(prefer, 409);
    for (const k of Object.keys(row)) delete row[k];
    Object.assign(row, original);
  }
  row.instanceId = randomUUID();
  await send(prefer, 404);
  row.instanceId = null;
  center.bandwidthOffer = () => null;
  await send(prefer, 409);
  assert.deepEqual(calls, []);
});

test('authorization and center identity are checked again before spending a live preference', async t => {
  const { tokenStore, calls, send, services } = await setup(t);
  const original = tokenStore.verify;
  for (const change of ['scope', 'session', 'center']) {
    let seen = 0;
    const verify = t.mock.method(tokenStore, 'verify', function (header) {
      const value = original.call(this, header);
      if (++seen !== 2) return value;
      if (change === 'scope') return { ...value, scopes: ['read'] };
      if (change === 'session') return { ...value, sessionId: 'changed' };
      services.operations.transfers = {};
      return value;
    });
    await send(prefer, change === 'center' ? 409 : 403);
    verify.mock.restore();
  }
  assert.deepEqual(calls, []);
});
