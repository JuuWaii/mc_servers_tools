// Round16 opt-in local panel TLS listener tests. Injected type-known cert fixture;
// no generation/bootstrap/tool install, no public bind, no real creds/EULA/MC.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPanelListener, PANEL_LISTENER_HOST, PanelListenerError } from '../auth/panel-listener.js';
import { createPanelCredentialRoutes } from '../auth/panel-credential-routes.js';
import { createPanelCredentialService } from '../auth/panel-credentials.js';
import { openDatabase } from '../db/database.js';
import { uuidv4 } from '../core/ids.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ID = '018f1d2a-0000-7000-8000-000000000001';
const OTHER = '018f1d2a-0000-7000-8000-000000000002';
const ADMIN = 'f7'.repeat(32);

// Type-known fixture, test-only. Matches the listener's injected cert/key.
let caPem;
let leafCertPem;
let leafKeyPem;
let dir;
let db;
let listener;
let address;
let panel;
let panelRoutes;
let token;

function rawTlsRequest(lines) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: PANEL_LISTENER_HOST, port: address.port, ca: caPem, servername: '127.0.0.1' }, () => {
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => resolve({ status: Number((data.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1] ?? 0), data }));
    socket.setTimeout(5000, () => socket.destroy(new Error('timeout')));
  });
}

function httpsRequest({ method = 'GET', pathname, headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const request = https.request({
      host: PANEL_LISTENER_HOST, port: address.port, path: pathname, method,
      headers: { ...headers, ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) },
      ca: caPem,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('timeout')));
    request.end(data);
  });
}
async function postJson(pathname, body, headers = {}) {
  const res = await httpsRequest({ method: 'POST', pathname, headers, body });
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* empty */ }
  return { ...res, json };
}
function fakeTokenStore() { return { verify: () => null, hasScope: () => false }; }

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-listener-'));
  const tlsDir = path.join(dir, 'tls');
  fs.mkdirSync(tlsDir);
  const runOpenSSL = (args) => execFileSync('/usr/bin/openssl', args, { cwd: tlsDir, stdio: 'pipe' });
  runOpenSSL(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=MC-Panel-Listener-Test-CA', '-addext', 'basicConstraints=critical,CA:TRUE']);
  runOpenSSL(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=127.0.0.1']);
  fs.writeFileSync(path.join(tlsDir, 'leaf.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  runOpenSSL(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.crt', '-days', '3650', '-extfile', 'leaf.cnf']);
  caPem = fs.readFileSync(path.join(tlsDir, 'ca.crt'), 'utf8');
  leafCertPem = fs.readFileSync(path.join(tlsDir, 'leaf.crt'), 'utf8');
  leafKeyPem = fs.readFileSync(path.join(tlsDir, 'leaf.key'), 'utf8');
  db = openDatabase(path.join(dir, 'data', 'panel.sqlite'), MIGRATIONS);
  panel = createPanelCredentialService({ db, isInstanceAllowed: () => true });
  const fakeInstances = { get: (id) => (id === ID || id === OTHER ? { id, name: id === ID ? 'A' : 'B', state: 'stopped', mcVersion: '1.21.4', core: 'paper', rootDir: '/secret' } : undefined) };
  const fakeViews = {
    list: () => ({ items: [{ id: ID, name: 'A', state: 'stopped', core: { type: 'paper' }, rootDir: '/secret' }, { id: OTHER, name: 'B', state: 'stopped', core: { type: 'paper' } }] }),
    view: (raw) => ({ id: raw.id, name: raw.name, state: raw.state, mcVersion: raw.mcVersion, core: { type: raw.core }, rootDir: raw.rootDir }),
    getOrThrow: (id) => fakeViews.view(fakeInstances.get(id)),
  };
  const config = { panelCredentialsEnabled: true, remoteEnabled: false, version: 'test', limits: { maxBodyBytes: 65536 } };
  panelRoutes = createPanelCredentialRoutes({
    config, tokenStore: fakeTokenStore(), maxBodyBytes: 65536,
    services: { panelCredentials: panel, instances: fakeInstances, instanceService: fakeViews, processManager: null },
  });
  listener = createPanelListener({ enabled: true, cert: leafCertPem, key: leafKeyPem, panelRoutes });
  address = await listener.listen();
  const minted = panel.mint({ actor: 'local-shell', instanceIds: [ID], hostBinding: 'listener-binding', ttlMs: 60_000 });
  token = (await postJson('/api/v1/auth/panel-credential/redeem', { code: minted.code, hostBinding: 'listener-binding' })).json.token;
  assert.match(token, /^[0-9a-f]{64}$/);
});
after(async () => {
  await listener.close();
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listener is disabled by default and requires injected TLS material', async () => {
  const disabled = createPanelListener({ panelRoutes: async () => true });
  assert.equal(disabled.enabled, false);
  assert.equal('server' in disabled, false);
  await assert.rejects(() => disabled.listen(), (e) => e instanceof PanelListenerError && e.code === 'LISTENER_DISABLED');
  assert.throws(() => createPanelListener({ enabled: true, panelRoutes: async () => true }), (e) => e.code === 'BAD_TLS_MATERIAL');
  assert.equal(PANEL_LISTENER_HOST, '127.0.0.1');
});

test('existing narrow handler works over TLS; only panel server-to-server paths are reachable', async () => {
  const me = await httpsRequest({ pathname: '/api/v1/auth/panel-credential/me', headers: { authorization: `Bearer ${token}` } });
  assert.equal(me.status, 200);
  const meJson = JSON.parse(me.body);
  assert.equal(meJson.credentialClass, 'panel:read');
  assert.equal(JSON.stringify(meJson).includes(token), false);

  const meta = await httpsRequest({ pathname: '/api/v1/panel/meta', headers: { authorization: `Bearer ${token}` } });
  assert.equal(meta.status, 200);
  const metaJson = JSON.parse(meta.body);
  assert.equal(metaJson.panel.credentialClass, 'panel:read');
  assert.equal(metaJson.capabilities.logs, false);

  const list = await httpsRequest({ pathname: '/api/v1/panel/instances', headers: { authorization: `Bearer ${token}` } });
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body).items.map((i) => i.id), [ID]);
  assert.equal(list.body.includes('/secret'), false);

  const detail = await httpsRequest({ pathname: `/api/v1/panel/instances/${ID}`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.includes('/secret'), false);

  // Generic/admin/browser routes are not forwarded by this listener.
  for (const pathname of ['/api/v1/watch/status', '/api/v1/watch/invitations']) {
    assert.equal((await httpsRequest({ pathname, headers: { authorization: 'Bearer ' + token } })).status, 404);
  }
  assert.equal((await httpsRequest({ pathname: '/api/v1/watch/redeem', method: 'POST', body: {} })).status, 404);
  assert.equal((await httpsRequest({ pathname: '/api/v1/instances', headers: { authorization: `Bearer ${token}` } })).status, 404);
  assert.equal((await httpsRequest({ pathname: '/api/v1/auth/revoke', method: 'POST', headers: { authorization: `Bearer ${token}` }, body: { sessionId: 'x' } })).status, 404);
  assert.equal((await httpsRequest({ pathname: '/api/v1/auth/panel-credential/mint', method: 'POST', body: { instanceIds: [ID] } })).status, 404);
  assert.equal((await httpsRequest({ pathname: '/health' })).status, 404);
});

test('listener rejects browser/Origin chrome and forwarded headers before handler', async () => {
  const origin = await httpsRequest({ pathname: '/api/v1/panel/meta', headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' } });
  assert.equal(origin.status, 403);
  assert.equal(JSON.parse(origin.body).error.code, 'BROWSER_REQUEST_REJECTED');
  const forwarded = await httpsRequest({ pathname: '/api/v1/panel/meta', headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '1.2.3.4' } });
  assert.equal(forwarded.status, 403);
  assert.equal(JSON.parse(forwarded.body).error.code, 'FORWARDED_HEADERS');
  const secFetch = await httpsRequest({ pathname: '/api/v1/panel/meta', headers: { authorization: `Bearer ${token}`, 'sec-fetch-site': 'cross-site' } });
  assert.equal(secFetch.status, 403);
});

test('all Sec-Fetch-* variants are rejected', async () => {
  for (const name of ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user']) {
    const res = await httpsRequest({ pathname: '/api/v1/panel/meta', headers: { authorization: `Bearer ${token}`, [name]: 'navigate' } });
    assert.equal(res.status, 403, name);
  }
});

test('raw duplicate Host/Authorization are rejected by raw header inspection', async () => {
  const host = `${PANEL_LISTENER_HOST}:${address.port}`;
  const duplicateHost = await rawTlsRequest([
    'GET /api/v1/panel/meta HTTP/1.1', `Host: ${host}`, 'Host: evil.example',
    `Authorization: Bearer ${token}`, 'Connection: close',
  ]);
  assert.notEqual(duplicateHost.status, 200);
  const duplicateAuth = await rawTlsRequest([
    'GET /api/v1/panel/meta HTTP/1.1', `Host: ${host}`,
    'Authorization: Bearer a', 'Authorization: Bearer b', 'Connection: close',
  ]);
  assert.equal(duplicateAuth.status, 403);
});

test('GET bodies are refused and POST requires bounded content-length, not chunked', async () => {
  const host = `${PANEL_LISTENER_HOST}:${address.port}`;
  const getBody = await rawTlsRequest([
    'GET /api/v1/panel/meta HTTP/1.1', `Host: ${host}`, `Authorization: Bearer ${token}`,
    'Content-Length: 1', 'Connection: close', '', 'x',
  ]);
  assert.equal(getBody.status, 400);
  const chunked = await rawTlsRequest([
    'POST /api/v1/auth/panel-credential/redeem HTTP/1.1', `Host: ${host}`,
    'Content-Type: application/json', 'Transfer-Encoding: chunked', 'Connection: close', '', '0', '', '',
  ]);
  assert.equal(chunked.status, 400);
  const noLength = await rawTlsRequest([
    'POST /api/v1/auth/panel-credential/redeem HTTP/1.1', `Host: ${host}`,
    'Content-Type: application/json', 'Connection: close',
  ]);
  assert.equal(noLength.status, 411);
});

test('raw origin-form only; dot/empty segments and empty query are rejected unnormalized', async () => {
  for (const pathname of ['/api/v1/panel/./meta', '/api/v1//panel/meta', '/api/v1/panel/meta?', '/api/v1/panel/meta#x']) {
    const res = await httpsRequest({ pathname, headers: { authorization: `Bearer ${token}` } });
    assert.notEqual(res.status, 200, pathname);
  }
});

test('handler returning false yields 404; public wrapper has no .server bypass', async () => {
  assert.equal('server' in listener, false);
  const local = createPanelListener({ enabled: true, cert: leafCertPem, key: leafKeyPem, panelRoutes: async () => false });
  const localAddress = await local.listen();
  try {
    const res = await new Promise((resolve, reject) => {
      https.request({ host: PANEL_LISTENER_HOST, port: localAddress.port, path: '/api/v1/panel/meta', ca: caPem, headers: { authorization: 'Bearer x' } }, (response) => {
        response.resume(); response.on('end', () => resolve(response.statusCode));
      }).on('error', reject).end();
    });
    assert.equal(res, 404);
  } finally { await local.close(); }
});

test('only exact method/path shapes are forwarded; query/uppercase UUID rejected', async () => {
  assert.equal((await httpsRequest({ pathname: '/api/v1/panel/meta?x=1', headers: { authorization: `Bearer ${token}` } })).status, 400);
  assert.equal((await httpsRequest({ pathname: `/api/v1/panel/instances/${ID.toUpperCase()}`, headers: { authorization: `Bearer ${token}` } })).status, 404);
  assert.equal((await httpsRequest({ pathname: '/api/v1/auth/panel-credential/redeem', method: 'GET' })).status, 404);
});
