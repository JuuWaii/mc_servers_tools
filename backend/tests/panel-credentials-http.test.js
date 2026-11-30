// R8 panel credential HTTP boundary (isolated temp backend; no DSH profile, no real creds).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApp } from '../server/app.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { SessionStore } from '../auth/sessions.js';
import { createPanelCredentialService, LOCAL_BACKEND_SOCKET } from '../auth/panel-credentials.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ADMIN = 'a1'.repeat(32);
let dir;
let db;
let app;
let base;
let instance;
let other;
let config;

function makeConfig(overrides = {}) {
  return {
    host: '127.0.0.1', port: 0, dataDir: dir, dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'), token: ADMIN, version: 'test-candidate',
    remoteEnabled: false, remoteOrigins: [], panelCredentialsEnabled: true,
    limits: { maxBodyBytes: 8192, eventBufferSize: 100, heartbeatMs: 60000, requestTimeoutMs: 10000,
      headersTimeoutMs: 5000, keepAliveTimeoutMs: 1000, sseMaxPerSession: 2, sseMaxGlobal: 8,
      sseMaxPending: 10, authFailuresPerMinute: 5 },
    ...overrides,
  };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-http-'));
  config = makeConfig();
  db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: dir, allowHotBackups: false });
  const panelCredentials = createPanelCredentialService({ db, isInstanceAllowed: (id) => instanceService.authorize(id), audit });
  instance = instanceService.create({ name: 'Panel A', mcVersion: '1.21.4', core: 'paper', port: null }, { actor: 'local-shell', requestId: null });
  other = instanceService.create({ name: 'Panel B', mcVersion: '1.21.4', core: 'paper', port: null }, { actor: 'local-shell', requestId: null });
  const tokenStore = new SessionStore({ db, staticToken: ADMIN });
  app = createApp({ config, bus, services: { instances, audit, bindings, instanceService, processManager, panelCredentials }, tokenStore });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

const origin = () => base;
const admin = () => ({ authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' });
const post = (pathname, body, headers = {}) => fetch(base + pathname, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = (pathname, headers = {}) => fetch(base + pathname, { headers });

async function mintOK() {
  const response = await post('/api/v1/auth/panel-credential/mint', { instanceIds: [instance.id], hostBinding: 'panel-bind', ttlMs: 60 * 60 * 1000 }, { ...admin(), origin: origin() });
  assert.equal(response.status, 200);
  return response.json();
}
async function redeemOK(code) {
  const response = await post('/api/v1/auth/panel-credential/redeem', { code, hostBinding: 'panel-bind' });
  assert.equal(response.status, 200);
  return response.json();
}

test('panel routes are unavailable when remoteEnabled is true', async () => {
  const remoteConfig = makeConfig({ remoteEnabled: true });
  const remoteApp = createApp({ config: remoteConfig, bus: new EventBus({ bufferSize: 10 }), services: {}, tokenStore: { verify: () => null, hasScope: () => false } });
  await new Promise((resolve) => remoteApp.server.listen(0, '127.0.0.1', resolve));
  const remoteBase = `http://127.0.0.1:${remoteApp.server.address().port}`;
  try {
    const response = await fetch(`${remoteBase}/api/v1/auth/panel-credential/me`, { headers: { authorization: 'Bearer x' } });
    assert.equal(response.status, 404);
  } finally {
    await new Promise((resolve) => remoteApp.server.close(resolve));
  }
});

test('mint requires static local admin + browser Origin; no token is returned', async () => {
  assert.equal((await post('/api/v1/auth/panel-credential/mint', { instanceIds: [instance.id], hostBinding: 'b' })).status, 401);
  assert.equal((await post('/api/v1/auth/panel-credential/mint', { instanceIds: [instance.id], hostBinding: 'b' }, { ...admin() })).status, 403, 'Origin required');
  assert.equal((await post('/api/v1/auth/panel-credential/mint', { instanceIds: [instance.id], hostBinding: 'b' }, { ...admin(), origin: origin(), 'x-forwarded-for': '1.2.3.4' })).status, 403);
  const result = await mintOK();
  assert.match(result.code, /^[0-9a-f]{32}$/);
  assert.equal('token' in result, false);
  assert.equal(result.credentialClass, 'panel:read');
  assert.deepEqual(result.scopes, ['panel:read']);
  const row = db.prepare('SELECT * FROM panel_credential WHERE id = ?').get(result.codeId);
  assert.ok(!JSON.stringify(row).includes(result.code));
});

test('redeem is loopback server-to-server only, returns bearer once and CAS', async () => {
  const minted = await mintOK();
  const withOrigin = await post('/api/v1/auth/panel-credential/redeem', { code: minted.code, hostBinding: 'panel-bind' }, { origin: origin() });
  assert.equal(withOrigin.status, 403, 'redeem must not send Origin');
  const redeemed = await redeemOK(minted.code);
  assert.match(redeemed.token, /^[0-9a-f]{64}$/);
  const replay = await post('/api/v1/auth/panel-credential/redeem', { code: minted.code, hostBinding: 'panel-bind' });
  assert.equal(replay.status, 401);
});

test('panel token sees sanitized read-only views only', async () => {
  const minted = await mintOK();
  const { token } = await redeemOK(minted.code);
  const panelAuth = { authorization: `Bearer ${token}` };

  const me = await get('/api/v1/auth/panel-credential/me', panelAuth);
  assert.equal(me.status, 200);
  const meBody = await me.json();
  assert.equal(meBody.credentialClass, 'panel:read');
  assert.deepEqual(meBody.instanceIds, [instance.id]);
  assert.ok(!JSON.stringify(meBody).includes(token));

  const list = await get('/api/v1/panel/instances', panelAuth);
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.deepEqual(listBody.items.map((item) => item.id), [instance.id]);
  const allowedKeys = ['id', 'name', 'state', 'mcVersion', 'core', 'java', 'port', 'players', 'metrics', 'updatedAtMs'];
  assert.deepEqual(Object.keys(listBody.items[0]).sort(), allowedKeys.sort());
  assert.equal(listBody.items[0].players, null);
  assert.deepEqual(Object.keys(listBody.items[0].metrics).sort(), ['mspt', 'msptReason', 'tps', 'tpsReason']);
  const serialized = JSON.stringify(listBody);
  for (const forbidden of ['rootDir', 'absPath', 'argv', 'startToken', 'token', 'javaBindingRunning', 'pid', 'stateReason']) {
    assert.ok(!serialized.includes(forbidden), `sanitized list must not expose ${forbidden}`);
  }

  const meta = await get('/api/v1/panel/meta', panelAuth);
  assert.equal(meta.status, 200);
  assert.equal((await meta.json()).capabilities.logs, false, 'logs are not exposed in the first scoped version');

  const detail = await get(`/api/v1/panel/instances/${instance.id}`, panelAuth);
  assert.equal(detail.status, 200);
  assert.ok(!JSON.stringify(await detail.json()).includes('rootDir'));

  const denied = await get(`/api/v1/panel/instances/${other.id}`, panelAuth);
  assert.equal(denied.status, 403);
  const logs = await get(`/api/v1/panel/instances/${instance.id}/logs?limit=10`, panelAuth);
  assert.equal(logs.status, 404, 'logs endpoint is intentionally absent');

  assert.equal((await get('/api/v1/panel/instances', { authorization: `Bearer ${ADMIN}` })).status, 401, 'admin token is not a panel token');
  assert.equal((await get('/api/v1/panel/instances')).status, 401);
  assert.equal((await get('/api/v1/panel/nope', panelAuth)).status, 404);
});

test('panel reads/management reject forwarded headers and generic fallback grants no privilege', async () => {
  const minted = await mintOK();
  const { token } = await redeemOK(minted.code);
  assert.equal((await get('/api/v1/panel/instances', { authorization: `Bearer ${token}`, 'x-forwarded-host': 'evil' })).status, 403);
  assert.equal((await get('/api/v1/panel/instances', { authorization: `Bearer ${token}`, forwarded: 'for=1.2.3.4' })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/instances`)).status, 401, 'normal API still requires auth');
  const panelAuth = { authorization: `Bearer ${token}` };
  assert.equal((await get('/api/v1/instances', panelAuth)).status, 401, 'panel bearer is not a normal API token');
  assert.equal((await post(`/api/v1/instances/${instance.id}/backups`, {}, panelAuth)).status, 401, 'panel bearer cannot create a backup');
  assert.equal((await get('/api/v1/auth/session', panelAuth)).status, 401, 'panel bearer cannot establish a generic session');
  assert.equal((await get('/api/v1/panel', panelAuth)).status, 404);
  assert.equal((await get('/api/v1/auth/panel-credential', panelAuth)).status, 404);
  assert.equal((await get(`/api/v1/panel/instances/${instance.id}/actions`, panelAuth)).status, 404);
});

test('mint payload must be a known-key object', async () => {
  const arrayBody = await fetch(base + '/api/v1/auth/panel-credential/mint', {
    method: 'POST', headers: { ...admin(), origin: origin() }, body: JSON.stringify([]),
  });
  assert.equal(arrayBody.status, 400);
  const unknownField = await post('/api/v1/auth/panel-credential/mint', { instanceIds: [instance.id], hostBinding: 'b', extra: true }, { ...admin(), origin: origin() });
  assert.equal(unknownField.status, 400);
});

test('revoke is static local admin only and takes effect immediately', async () => {
  const minted = await mintOK();
  const redeemed = await redeemOK(minted.code);
  const panelAuth = { authorization: `Bearer ${redeemed.token}` };
  assert.equal((await post('/api/v1/auth/panel-credential/revoke', { credentialId: redeemed.credentialId }, { ...admin(), origin: origin() })).status, 200);
  assert.equal((await get('/api/v1/auth/panel-credential/me', panelAuth)).status, 401);
  assert.equal((await post('/api/v1/auth/panel-credential/revoke', { credentialId: redeemed.credentialId })).status, 401);
});

test('local transport selector uses real listener socket, not caller origin claims', () => {
  // Unit-level assertion of the documented constant; real HTTP tests above exercise the route.
  assert.equal(LOCAL_BACKEND_SOCKET, '127.0.0.1');
  assert.ok(base.startsWith('http://127.0.0.1:'));
});
