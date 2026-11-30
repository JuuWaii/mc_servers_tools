// R87 unit tests: exact-agent-scoped, read-only panel diagnostic tool.
// No real DSH install; fake Tool registry/credentials/HTTP response only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPanelDiagnosticTool, PANEL_GRANT_KEY } from '../../dsh-panel-candidate/lib/diagnostic.mjs';

const OWNER = 'https://127.0.0.1:60434';
const BACKEND = 'https://127.0.0.1:60435';
const PIN = 'b'.repeat(64);
const TOKEN = 'c'.repeat(64);
const A = '018f1d2a-0000-7000-8000-000000000001';
const B = '018f1d2a-0000-7000-8000-000000000002';
const NOW = 1_700_000_000_000;
const AGENT = 'agent-exact-session';
const grant = (overrides = {}) => ({
  kind: 'grant',
  payload: { version: 1, credentialClass: 'panel:read', scopes: ['panel:read'], token: TOKEN, backendOrigin: BACKEND, leafSpkiSha256: PIN, allowedInstanceIds: [A], expiresAtMs: NOW + 60_000, ...overrides },
});
const credentials = (record) => ({ async readRecord(key) { return key === PANEL_GRANT_KEY && record !== null ? structuredClone(record) : undefined; } });
function requestMap(map, overrides = {}) {
  const calls = [];
  const request = async (options) => {
    calls.push(options);
    if (overrides.response) return overrides.response;
    const body = map[options.path];
    if (body === undefined) return { status: 404, headers: { 'content-type': 'application/json' }, body: '{}' };
    return { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) };
  };
  request.calls = calls;
  return request;
}
const metaBody = { version: '0.1.13', panel: { instanceIds: [A], expiresAtMs: NOW + 60_000 } };
const item = (id, name) => ({ id, name, state: 'running', core: { type: 'paper', version: null, loader: null, loaderVersion: null }, java: null, port: null, players: null, metrics: { tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source' }, mcVersion: '1.21.4', updatedAtMs: 1 });
const listBody = { items: [item(A, 'Alpha')] };
function make(record = grant(), opts = {}) {
  const registered = [];
  const registrations = [];
  const tools = { register(definition, options) { registered.push(definition); registrations.push(options); return () => { const i = registered.indexOf(definition); if (i >= 0) registered.splice(i, 1); }; } };
  const request = requestMap({ '/api/v1/panel/meta': metaBody, '/api/v1/panel/instances': listBody }, opts);
  const tool = createPanelDiagnosticTool({ tools, credentials: credentials(record), allowedAgentIds: opts.allowedAgentIds ?? [AGENT], backendOrigin: BACKEND, ca: 'test-ca', expectedSpkiSha256: PIN, request, clock: () => NOW });
  return { tools, registered, registrations, request, ...tool };
}

test('registers one ToolDefinition with exact-agent when gate and returns only grant-authorized sidebar DTO', async () => {
  const t = make();
  assert.equal(t.registered.length, 1);
  assert.equal(t.definition.name, 'mc_panel_read_diagnostic');
  assert.deepEqual(t.definition.parameters, { type: 'object', properties: {}, additionalProperties: false });
  assert.equal(t.definition.description.includes('Never performs actions'), true);
  const gate = t.registrations[0].when;
  assert.equal(gate({ agent: { id: AGENT } }), true);
  assert.equal(gate({ agent: { id: 'other-agent' } }), false);
  const out = await t.definition.execute({}, { agent: { id: AGENT }, signal: new AbortController().signal });
  assert.equal(out.schema, 'mc-tools/panel-diagnostic@1');
  assert.equal(out.configured, true);
  assert.equal(out.status, 'ok');
  assert.equal(out.instances.schema, 'mc-tools/sidebar-dto@1');
  assert.deepEqual(out.instances.items.map((x) => x.id), [A]);
  assert.equal(JSON.stringify(out).includes(B), false, 'out-of-scope B must not leak');
  assert.equal(JSON.stringify(out).includes(TOKEN), false, 'bearer must not leak');
  assert.equal(JSON.stringify(out).includes(BACKEND), false, 'backendOrigin must not leak');
  assert.equal(out.meta.schema, 'mc-tools/sidebar-dto@1');
  assert.equal(t.request.calls.length, 2);
  assert.ok(t.request.calls.every((c) => c.method === 'GET'));
  t.dispose();
  assert.equal(t.registered.length, 0);
});

test('wrong agent gets static unavailable with no credential/network access', async () => {
  const t = make();
  const out = await t.definition.execute({}, { agent: { id: 'other-agent' } });
  assert.deepEqual(out, { schema: 'mc-tools/panel-diagnostic@1', configured: false, status: 'unavailable', instances: null, meta: null });
  assert.equal(t.request.calls.length, 0);
  t.dispose();
});

test('without a grant returns unpaired and performs no backend request', async () => {
  const t = make(null);
  const out = await t.definition.execute({}, { agent: { id: AGENT } });
  assert.deepEqual(out, { schema: 'mc-tools/panel-diagnostic@1', configured: false, status: 'unpaired', instances: null, meta: null });
  assert.equal(t.request.calls.length, 0);
  t.dispose();
});

test('expired grant fails closed without request', async () => {
  const t = make(grant({ expiresAtMs: NOW - 1 }));
  await assert.rejects(() => t.definition.execute({}, { agent: { id: AGENT } }), (e) => e.code === 'GRANT_EXPIRED');
  assert.equal(t.request.calls.length, 0);
  t.dispose();
});

test('malformed backend output and unexpected response headers fail closed', async () => {
  const bad = make(grant(), { response: { status: 200, headers: { 'content-type': 'text/plain' }, body: '{}' } });
  await assert.rejects(() => bad.definition.execute({}, { agent: { id: AGENT } }), (e) => e.code === 'MALFORMED_BACKEND');
  bad.dispose();
  const header = make(grant(), { response: { status: 200, headers: { 'content-type': 'application/json', 'x-evil': '1' }, body: JSON.stringify(metaBody) } });
  await assert.rejects(() => header.definition.execute({}, { agent: { id: AGENT } }), (e) => e.code === 'MALFORMED_BACKEND');
  header.dispose();
});

test('backend packet containing an out-of-grant instance is rejected, never filtered into output', async () => {
  const t = make(grant(), { response: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [item(A, 'Alpha'), item(B, 'Beta')] }) } });
  await assert.rejects(() => t.definition.execute({}, { agent: { id: AGENT } }), (e) => e.code === 'MALFORMED_BACKEND');
  t.dispose();
});

test('empty/malformed agent allowlist fails closed at registration', () => {
  assert.throws(() => createPanelDiagnosticTool({ tools: { register() { return () => {}; } }, credentials: credentials(grant()), allowedAgentIds: [], backendOrigin: BACKEND, ca: 'ca', expectedSpkiSha256: PIN, request: async () => ({}) }), (e) => e.code === 'NO_AUTHORIZED_AGENTS');
  assert.throws(() => createPanelDiagnosticTool({ tools: { register() { return () => {}; } }, credentials: credentials(grant()), allowedAgentIds: ['x', 'x'], backendOrigin: BACKEND, ca: 'ca', expectedSpkiSha256: PIN, request: async () => ({}) }), (e) => e.code === 'BAD_AGENT_ALLOWLIST');
});

test('candidate registration is default off and requires toolEnabled + exact agent allowlist', async () => {
  const mod = await import('../../dsh-panel-candidate/index.js');
  const routes = [];
  const tools = { register(def, options) { routes.push({ def, options }); return () => {}; } };
  const ctx = {
    get(name) {
      if (name === 'tools') return tools;
      if (name === 'connection') return { allowsRemoteAuthorities: false, fetch: { register: () => async () => {} }, requestRejection: () => undefined };
      if (name === 'credentials') return { readRecord: async () => undefined, modifyRecord: async () => undefined, deleteRecord: async () => {} };
      return undefined;
    },
    effect(fn) { const cleanup = fn(); return () => {}; },
  };
  const base = { enabled: true, backendOrigin: BACKEND, allowedOwnerOrigin: OWNER, caPem: 'test-ca', expectedSpkiSha256: PIN };
  mod.apply(ctx, base);
  assert.equal(routes.length, 0, 'tool must be default off');
  mod.apply(ctx, { ...base, toolEnabled: true });
  assert.equal(routes.length, 0, 'tool must not register without exact agent allowlist');
  mod.apply(ctx, { ...base, toolEnabled: true, allowedAgentIds: [AGENT] });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].def.name, 'mc_panel_read_diagnostic');
  assert.equal(routes[0].options.when({ agent: { id: AGENT } }), true);
  assert.equal(routes[0].options.when({ agent: { id: 'other-agent' } }), false);
});
