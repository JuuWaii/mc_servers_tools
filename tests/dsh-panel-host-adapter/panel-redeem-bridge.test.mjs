// Round26 detached integration: real panel credential service/routes/listener
// + panel-redeem bridge + detached owner enrollment. Temp SQLite and TLS; no app/main.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { SessionStore } from '../../backend/auth/sessions.js';
import { createPanelCredentialService } from '../../backend/auth/panel-credentials.js';
import { createPanelCredentialRoutes } from '../../backend/auth/panel-credential-routes.js';
import { createPanelListener } from '../../backend/auth/panel-listener.js';
import { pinnedTlsRequest, spkiPinForCertificate } from './pinned-tls.mjs';
import { createPanelRedeemBridge } from '../../dsh-panel-enrollment/panel-redeem-bridge.mjs';
import { createHostEnrollmentService, PANEL_GRANT_KEY } from '../../dsh-panel-enrollment/host-enrollment.mjs';
import { createSidebarDtoAdapter, SIDEBAR_DTO_SCHEMA, SIDEBAR_INSTANCES_PATH, SIDEBAR_META_PATH } from '../../dsh-panel-enrollment/sidebar-dto-adapter.mjs';

const ID_A = '018f1d2a-0000-7000-8000-000000000001';
const ID_B = '018f1d2a-0000-7000-8000-000000000002';
const ADMIN = 'e9'.repeat(32);
const OWNER = Object.freeze({ kind: 'owner' });
const AUTH = Object.freeze({ kind: 'owner-local-pairing', confirm: true });
const OWNER_ORIGIN = 'https://127.0.0.1:60434';
const HOST_BINDING = 'f'.repeat(32);
let dir;
let caPem;
let leafPin;
let backendOrigin;
let adminBase;
let adminServer;
let listener;
let credentials;
let record;

function openssl(args, cwd = dir) { execFileSync('/usr/bin/openssl', args, { cwd, stdio: 'pipe' }); }
function fakeHostCredentials() {
  const map = new Map();
  return {
    map,
    async readRecord(key) { return map.get(key) === undefined ? undefined : structuredClone(map.get(key)); },
    async modifyRecord(key, mutate) { const next = await mutate(map.get(key) === undefined ? undefined : structuredClone(map.get(key))); if (next !== undefined) map.set(key, structuredClone(next)); return map.get(key) === undefined ? undefined : structuredClone(map.get(key)); },
    async deleteRecord(key) { map.delete(key); },
  };
}
function fakeConnection() {
  const routes = [];
  return { routes, fetch: { register: (route) => { routes.push(route); return async () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; } }, requestRejection: () => undefined, allowsRemoteAuthorities: false };
}
async function adminPost(pathname, body) {
  const response = await fetch(adminBase + pathname, {
    method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json', origin: adminBase }, body: JSON.stringify(body),
  });
  let json = null; try { json = await response.json(); } catch { /* empty */ }
  return { status: response.status, json };
}
function ownerRequest(body) {
  return new Request('http://dsh.internal/api/mc-panel/enroll', {
    method: 'POST',
    headers: { host: '127.0.0.1:60434', 'content-type': 'application/json', origin: OWNER_ORIGIN, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify(body),
  });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-bridge-'));
  fs.mkdirSync(path.join(dir, 'tls'));
  const tlsDir = path.join(dir, 'tls');
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=Panel-Bridge-CA', '-addext', 'basicConstraints=critical,CA:TRUE'], tlsDir);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=127.0.0.1'], tlsDir);
  fs.writeFileSync(path.join(tlsDir, 'leaf.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.crt', '-days', '3650', '-extfile', 'leaf.cnf'], tlsDir);
  caPem = fs.readFileSync(path.join(tlsDir, 'ca.crt'), 'utf8');
  leafPin = spkiPinForCertificate(fs.readFileSync(path.join(tlsDir, 'leaf.crt'), 'utf8'));

  const db = openDatabase(path.join(dir, 'data', 'panel.sqlite'), fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
  db.close();
  const reopened = openDatabase(path.join(dir, 'data', 'panel.sqlite'), fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
  const tokenStore = new SessionStore({ db: reopened, staticToken: ADMIN });
  const panel = createPanelCredentialService({ db: reopened, isInstanceAllowed: () => true, limits: { mintMaxPerWindow: 100, redeemMaxPerWindow: 100, redeemMaxFailures: 100 } });
  const fakeInstances = { get: (id) => ({ id, name: 'A', state: 'stopped', mcVersion: '1.21.4', core: { type: 'paper', version: null, loader: null, loaderVersion: null }, javaBinding: null, port: null, players: null, metrics: { tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source' }, updatedAtMs: 1 }) };
  const fakeViews = {
    view: (v) => ({
      id: v.id, name: v.name, state: v.state, mcVersion: v.mcVersion,
      core: { type: v.core?.type ?? null, version: v.core?.version ?? null, loader: v.core?.loader ?? null, loaderVersion: v.core?.loaderVersion ?? null },
      java: v.javaBinding ? { vendor: v.javaBinding.vendor, version: v.javaBinding.version, arch: v.javaBinding.arch } : null,
      port: v.port, players: null, metrics: v.metrics, updatedAtMs: v.updatedAtMs,
    }),
    getOrThrow: (id) => ({ id }),
    list: () => ({ items: [] }),
  };
  const config = { panelCredentialsEnabled: true, remoteEnabled: false, version: 'test', limits: { maxBodyBytes: 65536 } };
  const panelRoutes = createPanelCredentialRoutes({ config, tokenStore, maxBodyBytes: 65536, services: { panelCredentials: panel, instances: fakeInstances, instanceService: fakeViews } });

  adminServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      // Fixture admin surface only: mint/revoke, never redeem/panel reads.
      if (!['/api/v1/auth/panel-credential/mint', '/api/v1/auth/panel-credential/revoke'].includes(url.pathname)) { res.writeHead(404); res.end(); return; }
      const handled = await panelRoutes(req, res, url, randomUUID());
      if (!handled) { res.writeHead(404); res.end(); }
    } catch { if (!res.headersSent) { res.writeHead(500); res.end(); } }
  });
  await new Promise((resolve) => adminServer.listen(0, '127.0.0.1', resolve));
  adminBase = `http://127.0.0.1:${adminServer.address().port}`;

  listener = createPanelListener({ enabled: true, cert: fs.readFileSync(path.join(tlsDir, 'leaf.crt')), key: fs.readFileSync(path.join(tlsDir, 'leaf.key')), panelRoutes });
  const address = await listener.listen();
  backendOrigin = `https://127.0.0.1:${address.port}`;
  credentials = fakeHostCredentials();
});

after(async () => {
  if (listener) await listener.close();
  if (adminServer) await new Promise((resolve) => adminServer.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('real route -> bridge -> enrollment: exact code/hostBinding body, immutable ACL, token only in grant', async () => {
  const minted = await adminPost('/api/v1/auth/panel-credential/mint', { instanceIds: [ID_A], ttlMs: 60_000, hostBinding: HOST_BINDING });
  assert.equal(minted.status, 200);
  assert.equal('token' in minted.json, false);
  const captured = [];
  const bridge = createPanelRedeemBridge({
    backendOrigin, ca: caPem, expectedSpkiSha256: leafPin,
    request: async (options) => { captured.push(options); return pinnedTlsRequest(options); },
  });
  const connection = fakeConnection();
  const service = createHostEnrollmentService({ connection, credentials, redeem: bridge, allowedOwnerOrigin: OWNER_ORIGIN, backendOrigin, grantKey: PANEL_GRANT_KEY });
  const response = await connection.routes[0].fetch(ownerRequest({
    authorization: AUTH, pairCode: minted.json.code, hostBinding: HOST_BINDING,
    expectedSpkiSha256: leafPin, expectedInstanceIds: [ID_A],
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.enrolled, true);
  assert.equal(JSON.stringify(result).includes('token'), false);
  assert.equal(JSON.stringify(result).includes(minted.json.code), false);
  const grant = credentials.map.get(PANEL_GRANT_KEY);
  assert.equal(grant.kind, 'grant');
  assert.deepEqual(grant.payload.allowedInstanceIds, [ID_A]);
  assert.equal(grant.payload.backendOrigin, backendOrigin);
  assert.equal(grant.payload.leafSpkiSha256, leafPin);
  assert.equal(grant.payload.token.length, 64);

  const requestOptions = captured[0];
  assert.equal(requestOptions.path, '/api/v1/auth/panel-credential/redeem');
  assert.equal(requestOptions.method, 'POST');
  const sent = JSON.parse(requestOptions.body);
  assert.deepEqual(Object.keys(sent).sort(), ['code', 'hostBinding']);
  assert.equal(sent.code, minted.json.code);
  assert.equal(sent.hostBinding, HOST_BINDING);
  assert.equal('expectedSpkiSha256' in sent, false);
  assert.equal('backendOrigin' in sent, false);
  assert.equal('instanceIds' in sent, false);
  await service.dispose();
});

test('ACL is daemon-authoritative: mismatched expected ACL cannot overwrite grant', async () => {
  const first = await adminPost('/api/v1/auth/panel-credential/mint', { instanceIds: [ID_A], ttlMs: 60_000, hostBinding: HOST_BINDING });
  const bridge = createPanelRedeemBridge({ backendOrigin, ca: caPem, expectedSpkiSha256: leafPin, request: pinnedTlsRequest });
  const connection = fakeConnection();
  const service = createHostEnrollmentService({ connection, credentials, redeem: bridge, allowedOwnerOrigin: OWNER_ORIGIN, backendOrigin, grantKey: PANEL_GRANT_KEY });
  await connection.routes[0].fetch(ownerRequest({ authorization: AUTH, pairCode: first.json.code, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID_A] }));
  const before = structuredClone(credentials.map.get(PANEL_GRANT_KEY));
  const second = await adminPost('/api/v1/auth/panel-credential/mint', { instanceIds: [ID_A], ttlMs: 60_000, hostBinding: HOST_BINDING });
  const denied = await connection.routes[0].fetch(ownerRequest({ authorization: AUTH, pairCode: second.json.code, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID_B] }));
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).error.code, 'ALLOWLIST_MISMATCH');
  assert.deepEqual(credentials.map.get(PANEL_GRANT_KEY), before, 'grant ACL unchanged');
  await service.dispose();
});

test('bridge rejects plaintext, wrong fingerprint, and admin fixture exposes no HTTP redeem', async () => {
  assert.throws(() => createPanelRedeemBridge({ backendOrigin: 'http://127.0.0.1:31000', ca: caPem, expectedSpkiSha256: leafPin, request: pinnedTlsRequest }), (e) => e.code === 'BAD_BACKEND_ORIGIN');
  const bridge = createPanelRedeemBridge({ backendOrigin, ca: caPem, expectedSpkiSha256: leafPin, request: pinnedTlsRequest });
  await assert.rejects(() => bridge({ pairCode: 'c'.repeat(32), hostBinding: HOST_BINDING, expectedSpkiSha256: 'f'.repeat(64), backendOrigin }), (e) => e.code === 'IDENTITY_MISMATCH');
  const minted = await adminPost('/api/v1/auth/panel-credential/mint', { instanceIds: [ID_A], ttlMs: 60_000, hostBinding: HOST_BINDING });
  const plaintext = await fetch(adminBase + '/api/v1/auth/panel-credential/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: minted.json.code, hostBinding: HOST_BINDING }) });
  assert.equal(plaintext.status, 404, 'fixture HTTP surface has no redeem fallback');
});

test('bridge rejects redirects, wrong content type/fields, oversized body and over-TTL response', async () => {
  const cases = [
    [{ status: 302, headers: { 'content-type': 'application/json' }, body: '{}' }, 'REDIRECT_REJECTED'],
    [{ status: 200, headers: { 'content-type': 'text/plain' }, body: '{}' }, 'REDEEM_FAILED'],
    [{ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'a'.repeat(64), credentialId: 'c', instanceIds: [ID_A], expiresAtMs: Date.now() + 1000 }) }, 'REDEEM_FAILED'],
    [{ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'a'.repeat(64), credentialId: 'c', credentialClass: 'panel:read', scopes: ['panel:read'], instanceIds: [ID_A], expiresAtMs: Date.now() + 9 * 60 * 60 * 1000 }) }, 'REDEEM_FAILED'],
    [{ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'a'.repeat(64), credentialId: 'c', credentialClass: 'panel:read', scopes: ['panel:read'], instanceIds: [ID_A], expiresAtMs: Date.now() + 1000, pad: 'x'.repeat(70 * 1024) }) }, 'REDEEM_FAILED'],
  ];
  for (const [reply, code] of cases) {
    const bridge = createPanelRedeemBridge({ backendOrigin, ca: caPem, expectedSpkiSha256: leafPin, request: async () => reply });
    await assert.rejects(() => bridge({ pairCode: 'c'.repeat(32), hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, backendOrigin }), (e) => e.code === code);
  }
});

test('actual admin revoke invalidates redeemed token', async () => {
  const minted = await adminPost('/api/v1/auth/panel-credential/mint', { instanceIds: [ID_A], ttlMs: 60_000, hostBinding: HOST_BINDING });
  const bridge = createPanelRedeemBridge({ backendOrigin, ca: caPem, expectedSpkiSha256: leafPin, request: pinnedTlsRequest });
  const redeemed = await bridge({ pairCode: minted.json.code, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, backendOrigin });
  const me = await pinnedTlsRequest({ expectedSpkiSha256: leafPin, ca: caPem, host: '127.0.0.1', port: Number(new URL(backendOrigin).port), path: '/api/v1/auth/panel-credential/me', headers: { authorization: `Bearer ${redeemed.token}` } });
  assert.equal(me.status, 200);
  const revoked = await adminPost('/api/v1/auth/panel-credential/revoke', { credentialId: redeemed.credentialId });
  assert.equal(revoked.status, 200);
  const denied = await pinnedTlsRequest({ expectedSpkiSha256: leafPin, ca: caPem, host: '127.0.0.1', port: Number(new URL(backendOrigin).port), path: '/api/v1/auth/panel-credential/me', headers: { authorization: `Bearer ${redeemed.token}` } });
  assert.equal(denied.status, 401);
});


test('actual detached enrollment grant is read-compatible with sidebar DTO GETs (fake Cordis branded key)', async () => {
  const brandedKey = (scope, id) => {
    const key = `${scope}/${id}`;
    assert.match(key, /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/);
    return key;
  };
  const store = fakeHostCredentials();
  const grantKey = brandedKey('mc-tools', 'panel-grant');
  const minted = await adminPost('/api/v1/auth/panel-credential/mint', { instanceIds: [ID_A], ttlMs: 60_000, hostBinding: HOST_BINDING });
  assert.equal(minted.status, 200);
  const bridge = createPanelRedeemBridge({ backendOrigin, ca: caPem, expectedSpkiSha256: leafPin, request: pinnedTlsRequest });
  const enrollConnection = fakeConnection();
  const enrollment = createHostEnrollmentService({ connection: enrollConnection, credentials: store, redeem: bridge, allowedOwnerOrigin: OWNER_ORIGIN, backendOrigin, grantKey });
  // Direct detached enrollment; no owner HTTP POST / chat surface.
  await enrollment.startPairing({ principal: OWNER, authorization: AUTH, pairCode: minted.json.code, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID_A] });
  const grant = store.map.get(grantKey);
  assert.equal(grant.kind, 'grant');
  assert.equal(grant.payload.credentialClass, 'panel:read');
  assert.deepEqual(grant.payload.scopes, ['panel:read']);
  assert.deepEqual(grant.payload.allowedInstanceIds, [ID_A]);

  const dtoConnection = fakeConnection();
  const adapter = createSidebarDtoAdapter({ connection: dtoConnection, credentials: store, grantKey, allowedOwnerOrigin: OWNER_ORIGIN, backendOrigin, ca: caPem, expectedSpkiSha256: leafPin, request: pinnedTlsRequest });
  assert.equal(adapter.schema, SIDEBAR_DTO_SCHEMA);
  assert.deepEqual(dtoConnection.routes.map((r) => r.path), [SIDEBAR_INSTANCES_PATH, SIDEBAR_META_PATH]);
  const listResponse = await dtoConnection.routes[0].fetch(new Request('http://dsh.internal' + SIDEBAR_INSTANCES_PATH, { headers: { host: '127.0.0.1:60434', 'sec-fetch-site': 'same-origin' } }));
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json();
  assert.equal(list.schema, SIDEBAR_DTO_SCHEMA);
  assert.deepEqual(list.items.map((item) => item.id), [ID_A]);
  assert.equal(JSON.stringify(list).includes(grant.payload.token), false);
  assert.equal(JSON.stringify(list).includes('/instances'), false);

  const metaResponse = await dtoConnection.routes[1].fetch(new Request('http://dsh.internal' + SIDEBAR_META_PATH, { headers: { host: '127.0.0.1:60434', 'sec-fetch-site': 'same-origin' } }));
  assert.equal(metaResponse.status, 200);
  const meta = await metaResponse.json();
  assert.equal(meta.schema, SIDEBAR_DTO_SCHEMA);
  assert.equal(meta.backend.version, 'test');
  assert.equal(meta.console.loopback, true);
  assert.equal(meta.panel.startRequiresLocalConsole, true);
  assert.equal(JSON.stringify(meta).includes(grant.payload.token), false);
  await adapter.dispose();
  await enrollment.dispose();
});
