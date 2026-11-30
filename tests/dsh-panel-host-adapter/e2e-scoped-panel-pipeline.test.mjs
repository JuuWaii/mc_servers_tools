// R8 detached true pipeline: fixture admin HTTP mint → pinned-TLS redeem on the
// actual panel listener → bound Host grant → allowlisted reads → admin revoke.
// Temp SQLite + real SessionStore/credential service/route/listener, fresh TLS
// fixture. No production app/main/plugin/profile changes, no real creds, no external sends.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { SessionStore } from '../../backend/auth/sessions.js';
import { createPanelCredentialService } from '../../backend/auth/panel-credentials.js';
import { createPanelCredentialRoutes } from '../../backend/auth/panel-credential-routes.js';
import { createPanelListener } from '../../backend/auth/panel-listener.js';
import { pinnedTlsRequest, spkiPinForCertificate } from './pinned-tls.mjs';
import { createPairedPinnedTransport } from './paired-pinned-transport.mjs';
import { PANEL_GRANT_KEY } from './adapter.mjs';

const ADMIN = 'a8'.repeat(32);
let dir;
let db;
let appRoot;
let fixtureServer;
let fixtureBase;
let listener;
let listenerOrigin;
let approvedTrust;
let fakeCredentials;
let records;
let instanceA;
let instanceB;
let adminToken;

function openssl(args) { execFileSync('/usr/bin/openssl', args, { cwd: dir, stdio: 'pipe' }); }
function sha256(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }

function makeFakeCredentials() {
  const map = new Map();
  const calls = [];
  return {
    map, calls,
    async readRecord(key) { calls.push(['readRecord', key]); return map.get(key) === undefined ? undefined : structuredClone(map.get(key)); },
    async modifyRecord(key, mutate) {
      calls.push(['modifyRecord', key]);
      const next = await mutate(map.get(key) === undefined ? undefined : structuredClone(map.get(key)));
      if (next !== undefined) map.set(key, structuredClone(next));
      return map.get(key) === undefined ? undefined : structuredClone(map.get(key));
    },
    async deleteRecord(key) { calls.push(['deleteRecord', key]); map.delete(key); },
  };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-e2e-'));
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=MC-Panel-E2E-CA', '-addext', 'basicConstraints=critical,CA:TRUE']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=127.0.0.1']);
  fs.writeFileSync(path.join(dir, 'leaf.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.crt', '-days', '3650', '-extfile', 'leaf.cnf']);
  const caPem = fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8');
  const leafCertPem = fs.readFileSync(path.join(dir, 'leaf.crt'), 'utf8');
  const leafKeyPem = fs.readFileSync(path.join(dir, 'leaf.key'), 'utf8');
  const caPin = spkiPinForCertificate(caPem);
  const leafPin = spkiPinForCertificate(leafCertPem);

  appRoot = path.join(dir, 'data');
  db = openDatabase(path.join(appRoot, 'mc001.sqlite'), fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
  const bus = new EventBus({ bufferSize: 64 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: appRoot, bindings: null });
  instanceA = instanceService.create({ name: 'Panel A', mcVersion: '1.21.4', core: 'paper', port: null }, { actor: 'local-shell', requestId: null });
  instanceB = instanceService.create({ name: 'Panel B', mcVersion: '1.21.4', core: 'paper', port: null }, { actor: 'local-shell', requestId: null });
  const tokenStore = new SessionStore({ db, staticToken: ADMIN });
  const panel = createPanelCredentialService({ db, isInstanceAllowed: (id) => instanceService.authorize(id) });
  const config = { panelCredentialsEnabled: true, remoteEnabled: false, version: 'test', limits: { maxBodyBytes: 65536 } };
  const panelRoutes = createPanelCredentialRoutes({
    config, tokenStore, maxBodyBytes: 65536,
    services: { panelCredentials: panel, instances, instanceService },
  });

  // Fixture admin HTTP surface: actual narrow handler, but ONLY for the test host
  // mint/revoke endpoints; no production app/main.
  fixtureServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      const handled = await panelRoutes(req, res, url, randomUUID());
      if (!handled) { res.writeHead(404); res.end(); }
    } catch { if (!res.headersSent) { res.writeHead(500); res.end(); } }
  });
  await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  fixtureBase = `http://127.0.0.1:${fixtureServer.address().port}`;
  adminToken = ADMIN;

  listener = createPanelListener({ enabled: true, cert: leafCertPem, key: leafKeyPem, panelRoutes });
  const address = await listener.listen();
  listenerOrigin = `https://127.0.0.1:${address.port}`;
  approvedTrust = { backendUrl: listenerOrigin, caPem, caSpkiSha256: caPin, leafSpkiSha256: leafPin };
  fakeCredentials = makeFakeCredentials();
  records = fakeCredentials.map;
});

after(async () => {
  if (listener) await listener.close();
  if (fixtureServer) await new Promise((resolve) => fixtureServer.close(resolve));
  try { db?.close(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

async function adminPost(pathname, body, origin = fixtureBase) {
  const response = await fetch(fixtureBase + pathname, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json', origin },
    body: JSON.stringify(body),
  });
  let json = null; try { json = await response.json(); } catch { /* empty */ }
  return { status: response.status, json };
}

test('detached scoped pipeline: mint → pinned redeem → bound grant → allowlisted reads → revoke denies', async () => {
  // 1) User-local mint via fixture HTTP admin + Origin (no token returned).
  const minted = await adminPost('/api/v1/auth/panel-credential/mint', {
    instanceIds: [instanceA.id], ttlMs: 60_000, hostBinding: 'e2e-host-binding',
  });
  assert.equal(minted.status, 200);
  assert.match(minted.json.code, /^[0-9a-f]{32}$/);
  assert.equal('token' in minted.json, false);
  assert.match(minted.json.codeId, /^[0-9a-f-]{36}$/);

  // 2) Secure redeem over the actual TLS listener via verified pinned socket.
  const redeemed = await pinnedTlsRequest({
    expectedSpkiSha256: approvedTrust.leafSpkiSha256,
    ca: approvedTrust.caPem,
    host: '127.0.0.1',
    port: Number(new URL(listenerOrigin).port),
    path: '/api/v1/auth/panel-credential/redeem',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: minted.json.code, hostBinding: 'e2e-host-binding' }),
  });
  assert.equal(redeemed.status, 200);
  const redeemBody = JSON.parse(redeemed.body);
  assert.match(redeemBody.token, /^[0-9a-f]{64}$/);
  assert.equal(redeemBody.credentialClass, 'panel:read');
  assert.deepEqual(redeemBody.instanceIds, [instanceA.id]);

  // 3) Host stores ONLY the bound grant (URL/trust/code hash), never CA PEM.
  const transport = createPairedPinnedTransport({ credentials: fakeCredentials, approvedTrust });
  const saved = await transport.saveBinding({
    code: minted.json.code, token: redeemBody.token,
    expiresAtMs: Date.now() + 60_000, instanceIds: [instanceA.id],
  });
  assert.equal(saved.configured, true);
  assert.equal(saved.backendUrl, listenerOrigin);
  assert.equal(saved.leafSpkiSha256, approvedTrust.leafSpkiSha256);
  const grant = records.get(PANEL_GRANT_KEY);
  assert.equal(grant.kind, 'grant');
  assert.equal(grant.payload.backendUrl, listenerOrigin);
  assert.equal(grant.payload.caSpkiSha256, approvedTrust.caSpkiSha256);
  assert.equal(grant.payload.leafSpkiSha256, approvedTrust.leafSpkiSha256);
  assert.equal(grant.payload.codeHash, sha256(minted.json.code));
  assert.equal(JSON.stringify(grant).includes(minted.json.code), false, 'raw one-time code not stored');
  assert.equal(JSON.stringify(grant).includes('BEGIN CERTIFICATE'), false, 'CA PEM not stored in grant');
  const publicState = await transport.publicState();
  assert.equal(JSON.stringify(publicState).includes(redeemBody.token), false);
  assert.equal(JSON.stringify(publicState).includes(minted.json.code), false);

  // 4) Only allowlisted instance is readable; other instance is denied.
  const meta = await transport.meta();
  assert.equal(meta.panel.credentialClass, 'panel:read');
  const list = await transport.listInstances();
  assert.deepEqual(list.items.map((item) => item.id), [instanceA.id]);
  assert.equal(JSON.stringify(list).includes(instanceB.id), false, 'other instance not leaked');
  const detail = await transport.getInstance(instanceA.id);
  assert.equal(detail.id, instanceA.id);
  assert.equal(JSON.stringify(detail).includes(instanceB.id), false);
  await assert.rejects(() => transport.getInstance(instanceB.id), (e) => e.code === 'INSTANCE_FORBIDDEN');

  // 5) Admin revoke through the fixture admin surface; all panel reads now denied.
  const revoked = await adminPost('/api/v1/auth/panel-credential/revoke', { credentialId: redeemBody.credentialId });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.revoked, true);
  await assert.rejects(() => transport.meta(), (e) => ['BACKEND_STATUS', 'BACKEND_401'].includes(e.code) || e.status === 401);
  await assert.rejects(() => transport.listInstances(), (e) => ['BACKEND_STATUS', 'BACKEND_401'].includes(e.code) || e.status === 401);
  await assert.rejects(() => transport.getInstance(instanceA.id), (e) => ['BACKEND_STATUS', 'BACKEND_401'].includes(e.code) || e.status === 401);

  // 6) Non-leak: no token/code in errors/public values; replay redeem denied.
  const replay = await pinnedTlsRequest({
    expectedSpkiSha256: approvedTrust.leafSpkiSha256, ca: approvedTrust.caPem,
    host: '127.0.0.1', port: Number(new URL(listenerOrigin).port),
    path: '/api/v1/auth/panel-credential/redeem', method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: minted.json.code, hostBinding: 'e2e-host-binding' }),
  });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.includes(redeemBody.token), false);
});
