// R6 task53: revoke/expiry must close existing SSE streams scoped to the exact
// authenticated session, without affecting other sessions. Real loopback HTTPS
// proxy with a one-off test CA; no external network, no MC, no preview/profile.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { InstanceService } from '../runtime/instance-service.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { SessionStore } from '../auth/sessions.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ADMIN = 'e6'.repeat(32);
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-sse-revoke-'));
  const tlsDir = path.join(dir, 'tls');
  fs.mkdirSync(tlsDir);
  const runOpenSSL = (args) => execFileSync('/usr/bin/openssl', args, { cwd: tlsDir, stdio: 'pipe' });
  runOpenSSL(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=MC-SSE-Test-CA']);
  runOpenSSL(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1']);
  fs.writeFileSync(path.join(tlsDir, 'san.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
  runOpenSSL(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '1', '-extfile', 'san.cnf']);
  const ca = fs.readFileSync(path.join(tlsDir, 'ca.crt'));

  const config = {
    host: '127.0.0.1', port: 0, dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'), token: ADMIN, version: 'test',
    remoteEnabled: true, remoteOrigins: ['https://test.local'], backupsEnabled: false,
    limits: { maxBodyBytes: 65536, eventBufferSize: 100, heartbeatMs: 60000, requestTimeoutMs: 10000,
      headersTimeoutMs: 5000, keepAliveTimeoutMs: 1000, sseMaxPerSession: 2, sseMaxGlobal: 20,
      sseMaxPending: 10, authFailuresPerMinute: 100 },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: dir, allowHotBackups: false });
  const tokenStore = new SessionStore({ db, staticToken: ADMIN });
  const app = createApp({ config, bus, services: { instances, audit, bindings, instanceService, processManager }, tokenStore, logger: { error() {} } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const instance = instanceService.create({ name: 'SSE A', mcVersion: '1.21.4', core: 'paper', port: null }, { actor: 'local-shell', requestId: null });
  const appPort = app.server.address().port;

  const proxy = https.createServer({ key: fs.readFileSync(path.join(tlsDir, 'server.key')), cert: fs.readFileSync(path.join(tlsDir, 'server.crt')) }, (req, res) => {
    const upstream = http.request({ host: '127.0.0.1', port: appPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${appPort}` } }, (upres) => {
      res.writeHead(upres.statusCode, upres.headers);
      upres.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) { res.writeHead(502); } res.end(); });
    res.on('close', () => { if (!res.writableEnded) { try { upstream.destroy(); } catch { /* ignore */ } } });
    req.pipe(upstream);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));

  ctx = { dir, db, app, proxy, ca, tokenStore, instanceId: instance.id, proxyPort: proxy.address().port, bus };
});

after(async () => {
  await new Promise((resolve) => ctx.proxy.close(resolve));
  try { ctx.proxy.closeAllConnections?.(); } catch { /* ignore */ }
  await new Promise((resolve) => ctx.app.server.close(resolve));
  try { ctx.app.server.closeAllConnections?.(); } catch { /* ignore */ }
  try { ctx.db.close(); } catch { /* ignore */ }
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

function httpsRequest({ method = 'GET', pathname, headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const request = https.request({ host: '127.0.0.1', port: ctx.proxyPort, path: pathname, method, headers, ca: ctx.ca }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(8000, () => request.destroy(new Error('request timeout')));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function postJson(pathname, body, headers = ADMIN_AUTH) {
  const response = await httpsRequest({ method: 'POST', pathname, headers: { 'content-type': 'application/json', ...headers }, body });
  let json = null;
  try { json = JSON.parse(response.body); } catch { /* empty */ }
  return { ...response, json };
}
async function pairSession({ instanceIds } = {}) {
  const code = await postJson('/api/v1/auth/pair/code', { scopes: ['read'], instanceIds: instanceIds ?? null });
  assert.equal(code.status, 201);
  const paired = await postJson('/api/v1/auth/pair', { code: code.json.code, clientName: 'sse-test' }, {});
  assert.equal(paired.status, 200);
  return paired.json.session;
}

function openSse(pathname, token) {
  const state = { data: '', ended: false, status: null, response: null, request: null };
  state.connected = new Promise((resolve, reject) => {
    state.request = https.request({ host: '127.0.0.1', port: ctx.proxyPort, path: pathname, headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' }, ca: ctx.ca }, (response) => {
      state.response = response; state.status = response.statusCode;
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        state.data += chunk;
        if (state.data.includes(': connected')) resolve();
      });
      response.on('end', () => { state.ended = true; resolve(); });
      response.on('close', () => { state.ended = true; resolve(); });
    });
    state.request.on('error', (error) => { if (!state.ended) reject(error); });
    state.request.setTimeout(8000, () => state.request.destroy(new Error('sse timeout')));
    state.request.end();
  });
  state.endedPromise = new Promise((resolve) => {
    const timer = setInterval(() => { if (state.ended) { clearInterval(timer); resolve(true); } }, 10);
    timer.unref?.();
    const onClose = () => { if (state.response) { clearInterval(timer); resolve(true); } };
    state.endedWatcher = onClose;
    setTimeout(() => { clearInterval(timer); resolve(false); }, 5000).unref?.();
  });
  return state;
}
function closeSse(stream) { try { stream.request?.destroy(); } catch { /* ignore */ } }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('explicit revoke closes only that session\'s global and instance SSE streams', async () => {
  const session = await pairSession({ instanceIds: [ctx.instanceId] });
  const otherSession = await pairSession({ instanceIds: [ctx.instanceId] });
  const globalStream = openSse('/api/v1/events', session.token);
  const instanceStream = openSse(`/api/v1/instances/${ctx.instanceId}/logs/stream`, session.token);
  const controlStream = openSse('/api/v1/events', ADMIN);
  const pairedControl = openSse('/api/v1/events', otherSession.token);
  await Promise.all([globalStream.connected, instanceStream.connected, controlStream.connected, pairedControl.connected]);
  assert.equal(globalStream.status, 200);
  assert.equal(instanceStream.status, 200);
  assert.equal(controlStream.status, 200);
  assert.equal(pairedControl.status, 200);

  const revoked = await postJson('/api/v1/auth/revoke', { sessionId: session.sessionId });
  assert.equal(revoked.status, 200);
  assert.equal(await globalStream.endedPromise, true, 'global stream must close');
  assert.equal(await instanceStream.endedPromise, true, 'instance log stream must close');
  assert.match(globalStream.data, /"reason":"revoked"/);
  await wait(150);
  assert.equal(controlStream.ended, false, 'static admin stream must stay open');
  assert.equal(pairedControl.ended, false, 'other paired session stream must stay open');

  const afterApi = await httpsRequest({ pathname: '/api/v1/meta', headers: { authorization: `Bearer ${session.token}` } });
  assert.equal(afterApi.status, 401);
  const afterSse = await httpsRequest({ pathname: '/api/v1/events', headers: { authorization: `Bearer ${session.token}` } });
  assert.equal(afterSse.status, 401);
  closeSse(controlStream);
  closeSse(pairedControl);
  closeSse(globalStream);
  closeSse(instanceStream);
});

test('session expiry closes its SSE streams and not other sessions', async () => {
  const session = await pairSession({ instanceIds: [ctx.instanceId] });
  ctx.db.prepare('UPDATE auth_session SET expires_at_ms = ? WHERE id = ?').run(Date.now() + 300, session.sessionId);
  const globalStream = openSse('/api/v1/events', session.token);
  const instanceStream = openSse(`/api/v1/instances/${ctx.instanceId}/logs/stream`, session.token);
  const controlStream = openSse('/api/v1/events', ADMIN);
  await Promise.all([globalStream.connected, instanceStream.connected, controlStream.connected]);
  assert.equal(await globalStream.endedPromise, true, 'global stream must close at expiry');
  assert.equal(await instanceStream.endedPromise, true, 'instance stream must close at expiry');
  assert.match(globalStream.data, /"reason":"expired"/);
  await wait(150);
  assert.equal(controlStream.ended, false, 'static admin stream must stay open');
  closeSse(controlStream);
  closeSse(globalStream);
  closeSse(instanceStream);
});
