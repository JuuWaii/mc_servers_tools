// Detached DSH Host adapter tests: in-memory credentials + fake HTTP only.
// No DSH profile, no install/HMR, no real credential exchange, no external sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PANEL_GRANT_KEY, PANEL_CREDENTIAL_CLASS, PanelAdapterError,
  assertCanonicalBackendUrl, assertOwnerLocalTransport, createPanelHostAdapter, projectInstance, projectMeta,
} from './adapter.mjs';

const TOKEN = 'a'.repeat(64);
const ID = '018f1d2a-0000-7000-8000-000000000001';
const OTHER = '018f1d2a-0000-7000-8000-000000000002';
const NOW = 1_700_000_000_000;

function fakeCredentials() {
  const records = new Map();
  const calls = [];
  const forbidden = [];
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  return {
    records, calls, forbidden,
    async readRecord(key) { calls.push(['readRecord', key]); return clone(records.get(key)); },
    async modifyRecord(key, mutate) {
      calls.push(['modifyRecord', key]);
      const next = await mutate(clone(records.get(key)));
      if (next !== undefined) records.set(key, clone(next));
      return clone(records.get(key));
    },
    async deleteRecord(key) { calls.push(['deleteRecord', key]); records.delete(key); },
    async resolve() { forbidden.push('resolve'); throw new Error('ref fallback used'); },
    async set() { forbidden.push('set'); throw new Error('ref fallback used'); },
    async describe() { forbidden.push('describe'); throw new Error('ref fallback used'); },
    async unset() { forbidden.push('unset'); throw new Error('ref fallback used'); },
  };
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  fn.calls = calls;
  return fn;
}
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('backend URL must be canonical http://127.0.0.1:<explicit private port>', () => {
  assert.equal(assertCanonicalBackendUrl('http://127.0.0.1:31000'), 'http://127.0.0.1:31000');
  assert.equal(assertCanonicalBackendUrl('http://127.0.0.1:31000/'), 'http://127.0.0.1:31000');
  const bad = [
    'https://127.0.0.1:31000', 'http://localhost:31000', 'http://10.0.0.2:31000',
    'http://127.0.0.1', 'http://127.0.0.1:80', 'http://127.0.0.1:443', 'http://127.0.0.1:0',
    'http://127.0.0.1:31000/path', 'http://127.0.0.1:31000?x=1', 'http://user:pass@127.0.0.1:31000',
    'http://127.1:31000', 'http://127.000.000.001:31000', 'http://0x7f000001:31000', 'http://127.0.0.1:031000', 'http://127.0.0.1:99999',
  ];
  for (const value of bad) assert.throws(() => assertCanonicalBackendUrl(value), (e) => e instanceof PanelAdapterError);
});

test('grant is stored through modifyRecord only and never falls back to refs', async () => {
  const credentials = fakeCredentials();
  const adapter = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl: fakeFetch(() => jsonResponse({})), now: () => NOW });
  const saved = await adapter.saveGrant({ token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  assert.deepEqual(saved, { configured: true, credentialClass: PANEL_CREDENTIAL_CLASS, expiresAtMs: NOW + 60_000, instanceCount: 1 });
  assert.deepEqual(credentials.calls[0], ['modifyRecord', PANEL_GRANT_KEY]);
  assert.equal(credentials.records.get(PANEL_GRANT_KEY).kind, 'grant');
  assert.equal(credentials.records.get(PANEL_GRANT_KEY).payload.token, TOKEN);
  assert.equal(JSON.stringify(saved).includes(TOKEN), false, 'public summary must not contain token');
  const state = await adapter.publicState();
  assert.deepEqual(state, { configured: true, credentialClass: 'panel:read', expiresAtMs: NOW + 60_000, instanceCount: 1 });
  assert.equal(JSON.stringify(state).includes(TOKEN), false);
  await adapter.clearGrant();
  assert.equal(credentials.records.has(PANEL_GRANT_KEY), false);
  assert.deepEqual(credentials.forbidden, []);
});

test('grant is pinned to its exact backend origin', async () => {
  const credentials = fakeCredentials();
  const validMeta = { version: '0.1.13', panel: { credentialClass: 'panel:read', scopes: ['panel:read'], instanceIds: [ID], expiresAtMs: NOW + 60_000 } };
  const adapterA = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl: fakeFetch(() => jsonResponse(validMeta)), now: () => NOW });
  await adapterA.saveGrant({ token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  assert.equal(credentials.records.get(PANEL_GRANT_KEY).payload.backendOrigin, 'http://127.0.0.1:31000');
  const fetchB = fakeFetch(() => jsonResponse({}));
  const adapterB = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31001', fetchImpl: fetchB, now: () => NOW });
  await assert.rejects(() => adapterB.meta(), (e) => e.code === 'GRANT_ORIGIN_MISMATCH');
  assert.equal(fetchB.calls.length, 0, 'must not authorize or call a different listener');
  assert.equal((await adapterA.meta()).version, '0.1.13');
});

test('corrupt or expired grants fail closed; absent grant reports not configured', async () => {
  const credentials = fakeCredentials();
  const adapter = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl: fakeFetch(() => jsonResponse({})), now: () => NOW });
  assert.equal(await adapter.readGrant(), null);
  credentials.records.set(PANEL_GRANT_KEY, { kind: 'api-key', key: TOKEN });
  await assert.rejects(() => adapter.readGrant(), (e) => e.code === 'GRANT_CORRUPT');
  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { version: 1, token: TOKEN, credentialClass: 'panel:read', instanceIds: [ID], expiresAtMs: NOW - 1, backendOrigin: 'http://127.0.0.1:31000' } });
  await assert.rejects(() => adapter.readGrant(), (e) => e.code === 'GRANT_EXPIRED');
  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { version: 1, token: 'short', credentialClass: 'panel:read', instanceIds: [ID], expiresAtMs: NOW + 1000, backendOrigin: 'http://127.0.0.1:31000' } });
  await assert.rejects(() => adapter.readGrant(), (e) => e.code === 'GRANT_CORRUPT');
});

test('HTTP reads use canonical URL, bearer only in memory, redirect:error and strict projections', async () => {
  const credentials = fakeCredentials();
  const fetchImpl = fakeFetch((url) => {
    if (url.endsWith('/meta')) return jsonResponse({ version: '0.1.13', panel: { credentialClass: 'panel:read', scopes: ['panel:read'], instanceIds: [ID], expiresAtMs: NOW + 60_000 }, capabilities: { instances: true, logs: false, metrics: true }, secret: 'SHOULD_NOT_LEAK' });
    if (url.endsWith('/instances')) return jsonResponse({ items: [{ id: ID, name: 'A', state: 'stopped', mcVersion: '1.21.4', core: { type: 'paper' }, rootDir: '/absolute/should/not/leak', stateReason: '/abs/error', players: { online: 5 }, metrics: { tps: 20 }, updatedAtMs: NOW }] });
    if (url.endsWith(`/${ID}`)) return jsonResponse({ id: ID, name: 'A', state: 'stopped' });
    return jsonResponse({ error: { code: 'NOT_FOUND' } }, 404);
  });
  const adapter = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl, now: () => NOW });
  await adapter.saveGrant({ token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  const meta = await adapter.meta();
  assert.equal(meta.version, '0.1.13');
  assert.equal(meta.capabilities.logs, false);
  assert.equal(JSON.stringify(meta).includes('SHOULD_NOT_LEAK'), false);
  assert.equal(fetchImpl.calls[0].url, 'http://127.0.0.1:31000/api/v1/panel/meta');
  assert.equal(fetchImpl.calls[0].init.redirect, 'error');
  assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(fetchImpl.calls[0].init.headers.origin, undefined);

  const list = await adapter.listInstances();
  assert.deepEqual(Object.keys(list.items[0]).sort(), ['core', 'id', 'java', 'mcVersion', 'metrics', 'name', 'players', 'port', 'state', 'updatedAtMs'].sort());
  assert.equal(JSON.stringify(list).includes('rootDir'), false);
  assert.equal(JSON.stringify(list).includes('stateReason'), false);
  assert.equal(JSON.stringify(list).includes('/absolute'), false);

  const detail = await adapter.getInstance(ID);
  assert.equal(detail.id, ID);
  assert.equal(JSON.stringify(detail).includes(TOKEN), false);
});

test('local-record ACL filters list and denies detail before the request', async () => {
  const credentials = fakeCredentials();
  const fetchImpl = fakeFetch((url) => {
    if (url.endsWith('/instances')) return jsonResponse({ items: [
      { id: ID, name: 'A', state: 'stopped' },
      { id: OTHER, name: 'B', state: 'stopped' },
    ] });
    return jsonResponse({});
  });
  const adapter = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl, now: () => NOW });
  await adapter.saveGrant({ token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  const list = await adapter.listInstances();
  assert.deepEqual(list.items.map((item) => item.id), [ID]);
  const before = fetchImpl.calls.length;
  await assert.rejects(() => adapter.getInstance(OTHER), (e) => e.code === 'INSTANCE_FORBIDDEN');
  assert.equal(fetchImpl.calls.length, before, 'denied detail must not reach backend');
  await assert.rejects(() => adapter.getInstance(ID.toUpperCase()), (e) => e.code === 'BAD_INSTANCE_ID');
  await assert.rejects(() => adapter.saveGrant({ token: TOKEN, expiresAtMs: NOW + 1000, instanceIds: [ID.toUpperCase()] }), (e) => e.code === 'BAD_INSTANCE_ID');
});

test('backend redirect/error/oversize/invalid responses are sanitized', async () => {
  const credentials = fakeCredentials();
  await createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl: fakeFetch(() => jsonResponse({})), now: () => NOW })
    .saveGrant({ token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });

  for (const [name, handler, code] of [
    ['redirect', () => new Response('', { status: 302, headers: { location: 'http://evil.example' } }), 'BACKEND_REDIRECT'],
    ['error', () => jsonResponse({ error: { code: 'SOME_ERROR', message: 'token=' + TOKEN } }, 500), 'SOME_ERROR'],
    ['invalid', () => new Response('not-json', { status: 200 }), 'BACKEND_INVALID'],
    ['oversize', () => new Response('x'.repeat(300 * 1024), { status: 200 }), 'BACKEND_TOO_LARGE'],
  ]) {
    const adapter = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl: fakeFetch(handler), now: () => NOW });
    let error;
    try { await adapter.meta(); } catch (thrown) { error = thrown; }
    assert.equal(error?.code, code, name);
    assert.equal(JSON.stringify({ code: error.code, message: error.message }).includes(TOKEN), false, 'errors must not carry bearer');
    assert.equal(error.message, code, 'messages are the sanitized code only');
  }
});

test('timeout aborts without leaking the token', async () => {
  const credentials = fakeCredentials();
  const adapter = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', timeoutMs: 20, fetchImpl: (url, init) => new Promise((resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error('late')), 1000);
    init.signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(new Error(`aborted ${TOKEN}`)); });
  }), now: () => NOW });
  await adapter.saveGrant({ token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  await assert.rejects(() => adapter.meta(), (e) => e.code === 'BACKEND_UNREACHABLE' && e.message === 'BACKEND_UNREACHABLE');
});

test('bounded body read times out without waiting for the whole body', async () => {
  const credentials = fakeCredentials();
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"a":')); } });
  const adapter = createPanelHostAdapter({
    credentials, backendUrl: 'http://127.0.0.1:31000', timeoutMs: 100,
    fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
    now: () => NOW,
  });
  await adapter.saveGrant({ token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  await assert.rejects(() => adapter.meta(), (e) => e.code === 'BACKEND_BODY_TIMEOUT');
});

test('owner/local transport uses inspected APIs and fails closed when unprovable', () => {
  const origin = 'http://127.0.0.1:31000';
  const ownerConnection = {
    allowsRemoteAuthorities: false,
    requestRejection: () => undefined,
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    browserPeer: { principal: { kind: 'owner' } }, // shared peer; adapter must not rely on it as local proof
  };
  const webServer = { getOrigin: () => origin };
  const browserRequest = { headers: { host: '127.0.0.1:31000', origin } };
  assert.deepEqual(assertOwnerLocalTransport({ connection: ownerConnection, webServer, request: browserRequest, operation: 'browser' }), { ok: true, origin });
  assert.deepEqual(assertOwnerLocalTransport({ connection: ownerConnection, webServer, request: { headers: { host: '127.0.0.1:31000' } }, operation: 'server' }), { ok: true, origin });

  assert.throws(() => assertOwnerLocalTransport({ connection: { ...ownerConnection, allowsRemoteAuthorities: true }, webServer, request: browserRequest, operation: 'browser' }), (e) => e.code === 'REMOTE_UNVERIFIED');
  assert.throws(() => assertOwnerLocalTransport({ connection: {}, webServer, request: browserRequest, operation: 'browser' }), (e) => e.code === 'TRANSPORT_UNVERIFIED');
  assert.throws(() => assertOwnerLocalTransport({ connection: ownerConnection, webServer: { getOrigin: () => 'http://localhost:31000' }, request: browserRequest, operation: 'browser' }), (e) => ['BAD_BACKEND_URL', 'BAD_BACKEND_HOST'].includes(e.code));
  assert.throws(() => assertOwnerLocalTransport({ connection: ownerConnection, webServer, request: { headers: { host: '127.0.0.1:39999', origin } }, operation: 'browser' }), (e) => e.code === 'HOST_MISMATCH');
  assert.throws(() => assertOwnerLocalTransport({ connection: ownerConnection, webServer, request: { headers: { host: '127.0.0.1:31000' } }, operation: 'browser' }), (e) => e.code === 'BROWSER_ORIGIN_REQUIRED');
  assert.throws(() => assertOwnerLocalTransport({ connection: ownerConnection, webServer, request: { headers: { host: '127.0.0.1:31000', origin: 'https://evil.example' } }, operation: 'browser' }), (e) => e.code === 'BROWSER_ORIGIN_MISMATCH');
  assert.throws(() => assertOwnerLocalTransport({ connection: ownerConnection, webServer, request: { headers: { host: '127.0.0.1:31000', origin } }, operation: 'server' }), (e) => e.code === 'SERVER_ORIGIN_FORBIDDEN');
  assert.throws(() => assertOwnerLocalTransport({ connection: ownerConnection, webServer, request: { headers: { host: '127.0.0.1:31000', origin, 'x-forwarded-for': '1.2.3.4' } }, operation: 'browser' }), (e) => e.code === 'FORWARDED_HEADERS');
  assert.throws(() => assertOwnerLocalTransport({ connection: { ...ownerConnection, admit: () => ({ rejection: 403 }) }, webServer, request: browserRequest, operation: 'browser' }), (e) => e.code === 'TRANSPORT_REJECTED');
  assert.throws(() => assertOwnerLocalTransport({ connection: { ...ownerConnection, admit: () => ({ peer: { principal: { kind: 'guest' } } }) }, webServer, request: browserRequest, operation: 'browser' }), (e) => e.code === 'NOT_OWNER');
});

test('path allowlist and public projections reject unknown backend values', async () => {
  assert.throws(() => projectMeta({ version: 'x', panel: null }), (e) => e.code === 'BACKEND_INVALID');
  assert.equal(projectMeta({ version: 'x', panel: { credentialClass: 'panel:read', scopes: ['panel:read', 'admin'], instanceIds: [ID, 'not-a-uuid'], expiresAtMs: 1 }, unknown: 'x' }).panel.scopes.length, 1);
  const projected = projectInstance({ id: ID, name: 'a'.repeat(1000), state: 'stopped', rootDir: '/x', players: { online: 3 }, metrics: { tps: 20, tpsReason: 'src' }, secret: 'x' });
  assert.equal(projected.name.length, 256);
  assert.equal(JSON.stringify(projected).includes('rootDir'), false);
  assert.equal(JSON.stringify(projected).includes('secret'), false);
  assert.equal(projected.players, null);
  assert.equal(projected.metrics.tps, null);
  const credentials = fakeCredentials();
  const adapter = createPanelHostAdapter({ credentials, backendUrl: 'http://127.0.0.1:31000', fetchImpl: fakeFetch(() => jsonResponse({})), now: () => NOW });
  await assert.rejects(() => adapter.getInstance('not-a-uuid'), (e) => e.code === 'BAD_INSTANCE_ID');
});
