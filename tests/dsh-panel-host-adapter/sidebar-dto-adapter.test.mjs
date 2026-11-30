// Round27 adverse tests for the detached sidebar DTO adapter. Synthetic backend
// responses only; no DSH/profile/network/token exposure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSidebarDtoAdapter, DSH_FETCH_ORIGIN, PANEL_GRANT_KEY, SIDEBAR_INSTANCES_PATH, SIDEBAR_META_PATH } from '../../dsh-panel-enrollment/sidebar-dto-adapter.mjs';

const ID_A = '018f1d2a-0000-7000-8000-000000000001';
const ID_B = '018f1d2a-0000-7000-8000-000000000002';
const OWNER_ORIGIN = 'https://127.0.0.1:60434';
const BACKEND_ORIGIN = 'https://127.0.0.1:31000';
const PIN = 'b'.repeat(64);
const TOKEN = 'c'.repeat(64);
const NOW = 1_700_000_000_000;
const grantPayload = (overrides = {}) => ({
  version: 1,
  credentialClass: 'panel:read',
  scopes: ['panel:read'],
  token: TOKEN,
  backendOrigin: BACKEND_ORIGIN,
  leafSpkiSha256: PIN,
  allowedInstanceIds: [ID_A],
  expiresAtMs: NOW + 60_000,
  ...overrides,
});
const validItem = (overrides = {}) => ({
  id: ID_A,
  name: 'A',
  state: 'stopped',
  mcVersion: '1.21.4',
  core: { type: 'paper', version: null, loader: null, loaderVersion: null },
  java: null,
  port: null,
  players: null,
  metrics: { tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source' },
  updatedAtMs: 1,
  ...overrides,
});
function fakeCredentials(payload = grantPayload()) {
  const map = new Map([[PANEL_GRANT_KEY, { kind: 'grant', payload }]]);
  return { map, async readRecord(key) { return map.has(key) ? structuredClone(map.get(key)) : undefined; } };
}
function fakeConnection(rejection) {
  const routes = [];
  return { routes, fetch: { register: (route) => { routes.push(route); return async () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; } }, requestRejection: () => rejection, allowsRemoteAuthorities: false };
}
function fakeRequest(handler) {
  const calls = [];
  const request = async (options) => { calls.push(options); return handler(options); };
  request.calls = calls;
  return request;
}
function response(body, status = 200, type = 'application/json') {
  return { status, headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) };
}
function make({ payload = grantPayload(), handler = () => response({ items: [validItem()] }), owner = OWNER_ORIGIN, rejection = undefined } = {}) {
  const credentials = fakeCredentials(payload);
  const connection = fakeConnection(rejection);
  const request = fakeRequest(handler);
  const adapter = createSidebarDtoAdapter({ connection, credentials, grantKey: PANEL_GRANT_KEY, allowedOwnerOrigin: owner, backendOrigin: BACKEND_ORIGIN, ca: 'test-ca', expectedSpkiSha256: PIN, request, clock: () => NOW });
  return { adapter, connection, credentials, request };
}
function ownerRequest(path, { origin = OWNER_ORIGIN, url = DSH_FETCH_ORIGIN, fetchSite = 'same-origin', host = '127.0.0.1:60434' } = {}) {
  const headers = { host };
  if (origin !== undefined) headers.origin = origin;
  if (fetchSite !== undefined) headers['sec-fetch-site'] = fetchSite;
  return new Request(url + path, { headers });
}

test('valid grant and allowed item project only bounded fields; unknown secret/path fields are dropped', async () => {
  const { adapter, connection, request } = make({ handler: () => response({ items: [validItem({ rootDir: '/secret', authorization: 'Bearer hidden', metrics: validItem().metrics, extra: { path: '/x' } })] }) });
  const res = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: undefined }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.schema, 'mc-tools/sidebar-dto@1');
  assert.deepEqual(body.items.map((item) => item.id), [ID_A]);
  assert.deepEqual(Object.keys(body.items[0]).sort(), ['core', 'id', 'java', 'mcVersion', 'metrics', 'name', 'players', 'port', 'state', 'updatedAtMs'].sort());
  assert.equal(JSON.stringify(body).includes('/secret'), false);
  assert.equal(JSON.stringify(body).includes('Bearer hidden'), false);
  assert.equal(JSON.stringify(body).includes(TOKEN), false);
  assert.equal(request.calls[0].maxResponseBytes, 1024 * 1024);
  await adapter.dispose();
});

test('foreign or missing ACL member rejects the whole backend packet', async () => {
  for (const items of [[validItem(), validItem({ id: ID_B })], [{ ...validItem(), id: undefined }]]) {
    const { adapter, connection } = make({ handler: () => response({ items }) });
    const res = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: undefined }));
    assert.equal(res.status, 502);
    assert.equal((await res.json()).items, undefined);
    await adapter.dispose();
  }
});

test('malformed nested DTO fields (players/metrics/state/core) are rejected, not copied', async () => {
  const cases = [
    validItem({ players: { online: 3 } }),
    validItem({ metrics: { tps: 20, mspt: 10, tpsReason: 'no-source', msptReason: 'no-source' } }),
    validItem({ state: '/absolute/path' }),
    validItem({ core: { type: '/x', version: null, loader: null, loaderVersion: null } }),
  ];
  for (const item of cases) {
    const { adapter, connection } = make({ handler: () => response({ items: [item] }) });
    const res = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: undefined }));
    assert.equal(res.status, 502);
    await adapter.dispose();
  }
});

test('grant key/version/ACL/expiry enforced before backend fetch', async () => {
  assert.throws(() => createSidebarDtoAdapter({ connection: fakeConnection(), credentials: fakeCredentials(), grantKey: 'mc-tools/other', allowedOwnerOrigin: OWNER_ORIGIN, backendOrigin: BACKEND_ORIGIN, ca: 'ca', expectedSpkiSha256: PIN, request: fakeRequest(() => response({})) }), (e) => e.code === 'BAD_GRANT_KEY');
  for (const payload of [
    grantPayload({ version: 2 }),
    grantPayload({ allowedInstanceIds: [] }),
    grantPayload({ allowedInstanceIds: [ID_A, ID_A] }),
    grantPayload({ expiresAtMs: NOW }),
  ]) {
    const { adapter, connection, request } = make({ payload });
    const res = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: undefined }));
    assert.equal(res.status, 502);
    if (payload.expiresAtMs === NOW) assert.equal(request.calls.length, 0, 'expired grant must not fetch');
    await adapter.dispose();
  }
});

test('exact Host is required even without Origin: another loopback port and forwarding headers fail closed', async () => {
  const { adapter, connection } = make();
  const wrongPort = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, host: '127.0.0.1:60435' }));
  assert.equal(wrongPort.status, 403);
  assert.equal((await wrongPort.json()).error.code, 'OWNER_HOST_MISMATCH');
  for (const header of [{ 'x-forwarded-host': '127.0.0.1:60434' }, { via: '1.1 proxy' }, { 'proxy-connection': 'keep-alive' }, { 'x-forwarded-proto': 'https' }, { 'x-forwarded-anything': 'x' }, { forwarded: 'for=127.0.0.1' }]) {
    const forwarded = await connection.routes[0].fetch(new Request(DSH_FETCH_ORIGIN + SIDEBAR_INSTANCES_PATH, { headers: { host: '127.0.0.1:60434', 'sec-fetch-site': 'same-origin', ...header } }));
    assert.equal(forwarded.status, 403, Object.keys(header)[0]);
    assert.equal((await forwarded.json()).error.code, 'FORWARDED_HEADERS_REJECTED');
  }
  await adapter.dispose();
});

test('candidate refuses connection that allows remote authorities', async () => {
  const connection = fakeConnection();
  connection.allowsRemoteAuthorities = true;
  assert.throws(() => createSidebarDtoAdapter({ connection, credentials: fakeCredentials(), grantKey: PANEL_GRANT_KEY, allowedOwnerOrigin: OWNER_ORIGIN, backendOrigin: BACKEND_ORIGIN, ca: 'test-ca', expectedSpkiSha256: PIN, request: fakeRequest(() => response({})) }), (e) => e.code === 'REMOTE_AUTHORITIES_NOT_SUPPORTED');
});

test('sentinel origin still requires DSH owner admission: requestRejection is mandatory and fail-closed', async () => {
  const { adapter, connection } = make({ rejection: 403 });
  const rejected = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: 'same-origin' }));
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error.code, 'CSRF_REJECTED');
  await adapter.dispose();
});

test('owner origin/CSRF policy for GET is exact; absent Origin is allowed for same-origin GET', async () => {
  const { adapter, connection } = make();
  assert.equal((await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { url: 'https://127.0.0.1:9999' }))).status, 403);
  assert.equal((await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: 'https://evil.test' }))).status, 403);
  assert.equal((await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { fetchSite: 'cross-site' }))).status, 403);
  assert.equal((await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: undefined }))).status, 200);
  await adapter.dispose();
});

test('adapter fail output whitelists codes and never leaks backend error/path/token', async () => {
  const { adapter, connection } = make({ handler: () => { throw Object.assign(new Error('secret /absolute/token=' + TOKEN), { code: 'EVIL_INTERNAL' }); } });
  const res = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: undefined }));
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error.code, 'SIDEBAR_DTO_FAILED');
  assert.equal(JSON.stringify(body).includes('/absolute'), false);
  assert.equal(JSON.stringify(body).includes(TOKEN), false);
  await adapter.dispose();
});

test('backend content-type, malformed JSON and oversized body fail closed; meta projection is bounded', async () => {
  for (const handler of [() => response({ items: [validItem()] }, 200, 'text/plain'), () => response('{not json'), () => response('x'.repeat(1024 * 1024 + 1))]) {
    const { adapter, connection } = make({ handler });
    const res = await connection.routes[0].fetch(ownerRequest(SIDEBAR_INSTANCES_PATH, { origin: undefined, fetchSite: undefined }));
    assert.equal(res.status, 502);
    await adapter.dispose();
  }
  const meta = make({ handler: () => response({ version: '0.1.13', panel: { credentialClass: 'panel:read' } }) });
  const res = await meta.connection.routes[1].fetch(ownerRequest(SIDEBAR_META_PATH, { origin: undefined, fetchSite: undefined }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.schema, 'mc-tools/sidebar-dto@1');
  assert.equal(body.backend.version, '0.1.13');
  assert.equal(JSON.stringify(body).includes(TOKEN), false);
  await meta.adapter.dispose();
});
