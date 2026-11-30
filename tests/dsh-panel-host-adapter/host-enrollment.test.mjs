// Round24 candidate Host enrollment service tests: real temporary loopback TLS,
// fake DSH connection/credential seams, no DSH profile/plugin/network.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createHostEnrollmentService, ENROLLMENT_ROUTE, PANEL_GRANT_KEY } from '../../dsh-panel-enrollment/host-enrollment.mjs';
import { pinnedTlsRequest, spkiPinForCertificate } from './pinned-tls.mjs';

const OWNER = Object.freeze({ kind: 'owner' });
const AGENT = Object.freeze({ kind: 'agent' });
const PAIR_CODE = 'c'.repeat(32);
const HOST_BINDING = 'd'.repeat(32);
const TOKEN = 'a'.repeat(64);
const ID = '018f1d2a-0000-7000-8000-000000000001';
const OTHER = '018f1d2a-0000-7000-8000-000000000002';
const AUTH = Object.freeze({ kind: 'owner-local-pairing', confirm: true });
const OWNER_ORIGIN = 'https://127.0.0.1:60434';
let dir;
let caPem;
let leafPem;
let leafPin;
let server;
let serverState;
let backendOrigin;

function openssl(args) { execFileSync('/usr/bin/openssl', args, { cwd: dir, stdio: 'pipe' }); }
function fakeCredentials() {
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
  return {
    routes,
    fetch: { register: (route) => { routes.push(route); return async () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; } },
    requestRejection: () => undefined,
    allowsRemoteAuthorities: false,
  };
}
function makeRedeem(expectedPin, { instanceIds = [ID], token = TOKEN, requestCount, overridePin, beforeResolve } = {}) {
  return async ({ pairCode, hostBinding, expectedSpkiSha256 }) => {
    const result = await pinnedTlsRequest({
      expectedSpkiSha256: overridePin ?? expectedSpkiSha256 ?? expectedPin,
      ca: caPem, host: '127.0.0.1', port: server.address().port,
      path: '/redeem', method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairCode, hostBinding }),
    });
    if (result.status !== 200) throw new Error('redeem failed');
    if (requestCount) requestCount.count += 1;
    if (beforeResolve) await beforeResolve();
    return { token, credentialId: 'cred-1', credentialClass: 'panel:read', scopes: ['panel:read'], instanceIds, expiresAtMs: Date.now() + 60_000 };
  };
}
function routeRequest(body, { url = 'http://dsh.internal' + ENROLLMENT_ROUTE, headers = {} } = {}) {
  return new Request(url, {
    method: 'POST',
    headers: {
      host: '127.0.0.1:60434',
      'content-type': 'application/json',
      origin: OWNER_ORIGIN,
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
function body(overrides = {}) {
  return { authorization: AUTH, pairCode: PAIR_CODE, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID], ...overrides };
}
function makeService({ credentials = fakeCredentials(), connection = fakeConnection(), redeem = makeRedeem(leafPin), route = ENROLLMENT_ROUTE } = {}) {
  const service = createHostEnrollmentService({ connection, credentials, redeem, allowedOwnerOrigin: OWNER_ORIGIN, backendOrigin, route });
  return { service, credentials, connection };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-host-enroll-'));
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=Host-Enrollment-CA', '-addext', 'basicConstraints=critical,CA:TRUE']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=127.0.0.1']);
  fs.writeFileSync(path.join(dir, 'leaf.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.crt', '-days', '3650', '-extfile', 'leaf.cnf']);
  caPem = fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8');
  leafPem = fs.readFileSync(path.join(dir, 'leaf.crt'), 'utf8');
  leafPin = spkiPinForCertificate(leafPem);
  serverState = { urls: [], bodies: [] };
  server = https.createServer({ key: fs.readFileSync(path.join(dir, 'leaf.key')), cert: leafPem }, async (req, res) => {
    serverState.urls.push(req.url);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    serverState.bodies.push(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ token: TOKEN, credentialId: 'cred-1', instanceIds: [ID], expiresAtMs: Date.now() + 60_000 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  backendOrigin = `https://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('registers exact owner route; token stays in credentials; no token/code URL', async () => {
  const count = { count: 0 };
  const { service, credentials, connection } = makeService({ redeem: makeRedeem(leafPin, { requestCount: count }) });
  assert.equal(connection.routes.length, 1);
  assert.equal(connection.routes[0].path, ENROLLMENT_ROUTE);
  assert.deepEqual(connection.routes[0].methods, ['POST']);
  assert.equal(connection.routes[0].requestBody, 'buffered');

  const response = await connection.routes[0].fetch(routeRequest(body()));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.enrolled, true);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(JSON.stringify(result).includes(PAIR_CODE), false);
  const record = credentials.map.get(PANEL_GRANT_KEY);
  assert.equal(record.kind, 'grant');
  assert.equal(record.payload.token, TOKEN);
  assert.equal(record.payload.leafSpkiSha256, leafPin);
  assert.deepEqual(record.payload.allowedInstanceIds, [ID]);
  assert.equal(record.payload.credentialClass, 'panel:read');
  assert.deepEqual(record.payload.scopes, ['panel:read']);
  assert.equal(record.payload.hostBindingDigest, createHash('sha256').update(HOST_BINDING, 'utf8').digest('hex'));
  assert.match(record.payload.hostBindingId, /^[0-9a-f]{32}$/);
  assert.equal(record.payload.hostBindingProvenance, 'owner-console-entered-v1');
  assert.equal(count.count, 1);
  assert.deepEqual(serverState.urls, ['/redeem']);
  assert.equal(serverState.bodies[0].includes(PAIR_CODE), true);
  assert.equal(serverState.bodies[0].includes(TOKEN), false);

  const status = await service.status({ principal: OWNER });
  assert.equal(status.status, 'valid');
  assert.equal(JSON.stringify(status).includes(TOKEN), false);
  await service.revoke({ principal: OWNER, authorization: AUTH });
  assert.equal(credentials.map.has(PANEL_GRANT_KEY), false);
  await service.dispose();
  assert.equal(connection.routes.length, 0);
});

test('body is strict: exact keys only; unexpected backendOrigin/principal rejected before redeem', async () => {
  const { service, credentials, connection } = makeService();
  for (const extra of [{ backendOrigin: 'https://evil.test' }, { principal: { kind: 'owner' } }, { authorization: { ...AUTH, extra: true } }]) {
    if (extra.authorization) {
      const response = await connection.routes[0].fetch(routeRequest(body({ authorization: extra.authorization })));
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, 'EXPLICIT_AUTHORIZATION_REQUIRED');
      continue;
    }
    const response = await connection.routes[0].fetch(routeRequest(body(extra)));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'UNEXPECTED_FIELD');
  }
  assert.equal(credentials.map.size, 0);
  await service.dispose();
});

test('exact owner origin/port, CSRF headers and JSON content type are enforced', async () => {
  const { service, credentials, connection } = makeService();
  const cases = [
    [{ url: 'https://127.0.0.1:4444/api/mc-panel/enroll' }, 403, 'ORIGIN_MISMATCH'],
    [{ headers: { origin: 'https://evil.test' } }, 403, 'CSRF_REJECTED'],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403, 'CSRF_REJECTED'],
    [{ headers: { 'content-type': 'text/plain' } }, 400, 'BAD_CONTENT_TYPE'],
  ];
  for (const [opts, status, code] of cases) {
    const response = await connection.routes[0].fetch(routeRequest(body(), opts));
    assert.equal(response.status, status, code);
    assert.equal((await response.json()).error.code, code);
  }
  const missingCsrf = await connection.routes[0].fetch(new Request('http://dsh.internal' + ENROLLMENT_ROUTE, { method: 'POST', headers: { host: '127.0.0.1:60434', 'content-type': 'application/json' }, body: JSON.stringify(body()) }));
  assert.equal(missingCsrf.status, 403);
  assert.equal((await missingCsrf.json()).error.code, 'CSRF_REJECTED');
  assert.equal(credentials.map.size, 0);
  await service.dispose();
});

test('configured candidate route (not the default ENROLLMENT_ROUTE) is accepted exactly', async () => {
  const { service, connection } = makeService({ route: '/api/mc-tools-candidate/enroll' });
  const response = await connection.routes[0].fetch(routeRequest(body(), { url: 'http://dsh.internal/api/mc-tools-candidate/enroll' }));
  assert.equal(response.status, 200);
  await service.dispose();
});

test('exact Host and forwarding-header rejection are independent of Origin', async () => {
  const { service, connection } = makeService();
  const wrongPort = await connection.routes[0].fetch(routeRequest(body(), { headers: { host: '127.0.0.1:60435' } }));
  assert.equal(wrongPort.status, 403);
  assert.equal((await wrongPort.json()).error.code, 'OWNER_HOST_MISMATCH');
  for (const header of [{ 'x-forwarded-host': '127.0.0.1:60434' }, { via: '1.1 proxy' }, { 'proxy-connection': 'keep-alive' }, { 'x-forwarded-proto': 'https' }, { 'x-forwarded-anything': 'x' }, { forwarded: 'for=127.0.0.1' }]) {
    const forwarded = await connection.routes[0].fetch(routeRequest(body(), { headers: header }));
    assert.equal(forwarded.status, 403, Object.keys(header)[0]);
    assert.equal((await forwarded.json()).error.code, 'FORWARDED_HEADERS_REJECTED');
  }
  await service.dispose();
});

test('body byte limit is enforced before JSON allocation/parse', async () => {
  const { service, credentials, connection } = makeService();
  const response = await connection.routes[0].fetch(routeRequest(JSON.stringify(body()) + ' '.repeat(20 * 1024)));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, 'BODY_TOO_LARGE');
  assert.equal(credentials.map.size, 0);
  await service.dispose();
});

test('explicit owner authorization required; non-owner direct call rejected', async () => {
  const { service, credentials } = makeService();
  await assert.rejects(() => service.startPairing({ principal: AGENT, authorization: AUTH, pairCode: PAIR_CODE, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID] }), (e) => e.code === 'OWNER_REQUIRED');
  await assert.rejects(() => service.startPairing({ principal: OWNER, authorization: { kind: 'owner-local-pairing', confirm: false }, pairCode: PAIR_CODE, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID] }), (e) => e.code === 'EXPLICIT_AUTHORIZATION_REQUIRED');
  assert.equal(credentials.map.size, 0);
  await service.dispose();
});

test('fingerprint mismatch fails before HTTP and commits nothing', async () => {
  const before = serverState.urls.length;
  const { service, credentials, connection } = makeService({ redeem: makeRedeem(leafPin, { overridePin: 'f'.repeat(64) }) });
  const response = await connection.routes[0].fetch(routeRequest(body()));
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, 'REDEEM_FAILED');
  assert.equal(credentials.map.size, 0);
  assert.equal(serverState.urls.length, before);
  await service.dispose();
});

test('exact allowlist mismatch commits nothing', async () => {
  const { service, credentials, connection } = makeService({ redeem: makeRedeem(leafPin, { instanceIds: [OTHER] }) });
  const response = await connection.routes[0].fetch(routeRequest(body()));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'ALLOWLIST_MISMATCH');
  assert.equal(credentials.map.size, 0);
  await service.dispose();
});

test('single-flight blocks concurrent enrollment/revoke; dispose prevents late commit; CAS detects external change', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { service, credentials } = makeService({ redeem: async (input) => {
    await gate;
    const result = await makeRedeem(leafPin)(input);
    return result;
  } });
  const pending = service.startPairing({ principal: OWNER, authorization: AUTH, pairCode: PAIR_CODE, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID] });
  await tick();
  await assert.rejects(() => service.revoke({ principal: OWNER, authorization: AUTH }), (e) => e.code === 'ENROLLMENT_BUSY');
  await service.dispose();
  release();
  await assert.rejects(pending, (e) => e.code === 'SERVICE_DISPOSED');
  assert.equal(credentials.map.size, 0);

  const secondCredentials = fakeCredentials();
  const second = makeService({ credentials: secondCredentials, redeem: makeRedeem(leafPin, { beforeResolve: async () => { secondCredentials.map.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { external: true } }); } }) });
  await assert.rejects(() => second.service.startPairing({ principal: OWNER, authorization: AUTH, pairCode: PAIR_CODE, hostBinding: HOST_BINDING, expectedSpkiSha256: leafPin, expectedInstanceIds: [ID] }), (e) => e.code === 'CREDENTIAL_CONFLICT');
});

test('status projects only validated allowlisted values, not raw strings', async () => {
  const { service, credentials } = makeService();
  credentials.map.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { backendOrigin: 'https://evil.test', leafSpkiSha256: 'not-a-pin', allowedInstanceIds: ['raw-string'], expiresAtMs: 'soon' } });
  const invalid = await service.status({ principal: OWNER });
  assert.deepEqual(invalid, { configured: true, status: 'invalid' });
  credentials.map.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { backendOrigin, leafSpkiSha256: leafPin, allowedInstanceIds: [ID], expiresAtMs: Date.now() + 1000, credentialClass: 'panel:read', scopes: ['panel:read'], hostBindingId: '1'.repeat(32), hostBindingDigest: '2'.repeat(64), hostBindingProvenance: 'owner-console-entered-v1' } });
  const valid = await service.status({ principal: OWNER });
  assert.equal(valid.status, 'valid');
  assert.equal(valid.backendOrigin, backendOrigin);
  assert.deepEqual(valid.allowedInstanceIds, [ID]);
  await service.dispose();
});
