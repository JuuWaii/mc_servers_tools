// Round15 detached compatibility spike tests: real ephemeral loopback HTTPS only,
// fake in-memory credentials, fixture code/token. No plugin/profile/production creds.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { spkiPinForCertificate } from './pinned-tls.mjs';
import { createPairedPinnedTransport, assertApprovedBackendUrl, PairedTransportError } from './paired-pinned-transport.mjs';
import { PANEL_GRANT_KEY } from './adapter.mjs';

const ID = '018f1d2a-0000-7000-8000-000000000001';
const OTHER = '018f1d2a-0000-7000-8000-000000000002';
const CODE = 'c'.repeat(32);
const TOKEN = 'a'.repeat(64);
const NOW = 1_700_000_000_000;
let dir;
let caPem;
let caPin;
let leafPin;
let approvedTrust;
let server;
let serverState;
let baselinePayload;

function openssl(args) { execFileSync('/usr/bin/openssl', args, { cwd: dir, stdio: 'pipe' }); }
function makeServer(tlsMaterial, handler) {
  const state = { requests: [], connections: 0 };
  const srv = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, (req, res) => {
    state.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null });
    handler(req, res, state);
  });
  srv.on('connection', () => { state.connections += 1; });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, state, port: srv.address().port })));
}
function closeServer(entry) { return new Promise((resolve) => { entry.srv.close(() => resolve()); entry.srv.closeAllConnections?.(); }); }

function fakeCredentials() {
  const records = new Map();
  const calls = [];
  const forbidden = [];
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    records, calls, forbidden,
    async readRecord(key) { calls.push(['readRecord', key]); return clone(records.get(key)); },
    async modifyRecord(key, mutate) { calls.push(['modifyRecord', key]); const next = await mutate(clone(records.get(key))); if (next !== undefined) records.set(key, clone(next)); return clone(records.get(key)); },
    async deleteRecord(key) { calls.push(['deleteRecord', key]); records.delete(key); },
    async resolve() { forbidden.push('resolve'); throw new Error('ref fallback'); },
    async set() { forbidden.push('set'); throw new Error('ref fallback'); },
    async describe() { forbidden.push('describe'); throw new Error('ref fallback'); },
  };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-paired-pinned-'));
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=MC-Paired-Spike-CA', '-addext', 'basicConstraints=critical,CA:TRUE']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=leaf']);
  fs.writeFileSync(path.join(dir, 'leaf.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
  openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.crt', '-days', '1', '-extfile', 'leaf.cnf']);
  caPem = fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8');
  const leaf = fs.readFileSync(path.join(dir, 'leaf.crt'), 'utf8');
  caPin = spkiPinForCertificate(caPem);
  leafPin = spkiPinForCertificate(leaf);
  const entry = await makeServer({ cert: leaf, key: fs.readFileSync(path.join(dir, 'leaf.key')) }, (req, res, state) => {
    if (req.url === '/api/v1/panel/meta') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.1.13',
        panel: { credentialClass: 'panel:read', scopes: ['panel:read'], instanceIds: [ID], expiresAtMs: NOW + 60_000 },
        capabilities: { instances: true, logs: false, metrics: true },
      }));
      return;
    }
    if (req.url === '/api/v1/panel/instances') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [
        { id: ID, name: 'A', state: 'stopped', mcVersion: '1.21.4', core: { type: 'paper' }, rootDir: '/leak' },
        { id: OTHER, name: 'B', state: 'stopped' },
      ] }));
      return;
    }
    if (req.url === `/api/v1/panel/instances/${ID}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: ID, name: 'A', state: 'stopped', stateReason: '/leak' }));
      return;
    }
    res.writeHead(404); res.end('nope');
  });
  server = entry;
  approvedTrust = { backendUrl: `https://127.0.0.1:${entry.port}`, caPem, caSpkiSha256: caPin, leafSpkiSha256: leafPin };
  baselinePayload = {
    version: 1,
    token: TOKEN,
    expiresAtMs: NOW + 60_000,
    instanceIds: [ID],
    credentialClass: 'panel:read',
    backendUrl: approvedTrust.backendUrl,
    caSpkiSha256: caPin,
    leafSpkiSha256: leafPin,
    codeHash: createHash('sha256').update(CODE, 'utf8').digest('hex'),
  };
});
after(async () => { if (server) await closeServer(server); fs.rmSync(dir, { recursive: true, force: true }); });

test('binding stores expected URL + nonsecret trust and code hash only', async () => {
  const credentials = fakeCredentials();
  const transport = createPairedPinnedTransport({ credentials, approvedTrust, now: () => NOW });
  const saved = await transport.saveBinding({ code: CODE, token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  assert.equal(saved.configured, true);
  assert.equal(saved.backendUrl, approvedTrust.backendUrl);
  assert.equal(saved.caSpkiSha256, caPin);
  assert.equal(saved.leafSpkiSha256, leafPin);
  const payload = credentials.records.get(PANEL_GRANT_KEY).payload;
  assert.equal(payload.backendUrl, approvedTrust.backendUrl);
  assert.equal(payload.caSpkiSha256, caPin);
  assert.equal(payload.leafSpkiSha256, leafPin);
  assert.equal(payload.codeHash, createHash('sha256').update(CODE, 'utf8').digest('hex'));
  assert.equal(JSON.stringify(payload).includes(CODE), false, 'raw ceremony code must not be stored');
  assert.equal(JSON.stringify(payload).includes('BEGIN CERTIFICATE'), false, 'CA PEM must not be stored in grant');
  const state = await transport.publicState();
  assert.equal(JSON.stringify(state).includes(TOKEN), false);
  assert.equal(JSON.stringify(state).includes(CODE), false);
  assert.equal(state.backendUrl, approvedTrust.backendUrl);
  assert.equal(credentials.forbidden.length, 0, 'no ref fallback');
});

test('normal ephemeral TLS meta/list/detail use only exact allowed routes and auth', async () => {
  const credentials = fakeCredentials();
  const transport = createPairedPinnedTransport({ credentials, approvedTrust, now: () => NOW });
  await transport.saveBinding({ code: CODE, token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  const before = server.state.requests.length;
  const meta = await transport.meta();
  assert.equal(meta.version, '0.1.13');
  assert.equal(meta.capabilities.logs, false);
  const list = await transport.listInstances();
  assert.deepEqual(list.items.map((item) => item.id), [ID], 'local ACL filters other instance');
  assert.equal(JSON.stringify(list).includes('rootDir'), false);
  const detail = await transport.getInstance(ID);
  assert.equal(detail.id, ID);
  assert.equal(JSON.stringify(detail).includes('stateReason'), false);
  const calls = server.state.requests.slice(before);
  assert.deepEqual(calls.map((c) => c.url), ['/api/v1/panel/meta', '/api/v1/panel/instances', `/api/v1/panel/instances/${ID}`]);
  assert.ok(calls.every((c) => c.method === 'GET' && c.authorization === `Bearer ${TOKEN}`));
  assert.equal(server.state.connections >= 3, true);
});

test('binding mismatch/plaintext/arbitrary address fail before any request', async () => {
  assert.throws(() => createPairedPinnedTransport({ credentials: fakeCredentials(), approvedTrust: { ...approvedTrust, backendUrl: 'http://127.0.0.1:31000' } }), (e) => e.code === 'BAD_APPROVED_URL');
  assert.throws(() => assertApprovedBackendUrl('https://10.0.0.1:31000'), (e) => e.code === 'BAD_APPROVED_URL');

  const credentials = fakeCredentials();
  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { ...baselinePayload, backendUrl: 'https://127.0.0.1:39999' } });
  let requestCalls = 0;
  const transport = createPairedPinnedTransport({ credentials, approvedTrust, now: () => NOW, request: async () => { requestCalls += 1; throw new Error('must not request'); } });
  await assert.rejects(() => transport.meta(), (e) => e.code === 'BINDING_TRUST_MISMATCH');
  assert.equal(requestCalls, 0);

  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { ...baselinePayload, leafSpkiSha256: '0'.repeat(64) } });
  await assert.rejects(() => transport.meta(), (e) => e.code === 'BINDING_TRUST_MISMATCH');
  assert.equal(requestCalls, 0);

  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { ...baselinePayload, backendUrl: 'https://10.0.0.1:31000' } });
  await assert.rejects(() => transport.meta(), (e) => e.code === 'BINDING_TRUST_MISMATCH');
  assert.equal(requestCalls, 0);
});

test('injected request shim only receives preapproved trust, exact route and fixture token', async () => {
  const credentials = fakeCredentials();
  const calls = [];
  const request = async (options) => {
    calls.push(options);
    return { status: 200, body: JSON.stringify({ version: 'x', panel: { credentialClass: 'panel:read', scopes: ['panel:read'], instanceIds: [ID], expiresAtMs: NOW + 1 }, capabilities: {} }) };
  };
  const transport = createPairedPinnedTransport({ credentials, approvedTrust, request, now: () => NOW });
  await transport.saveBinding({ code: CODE, token: TOKEN, expiresAtMs: NOW + 60_000, instanceIds: [ID] });
  await transport.meta();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].expectedSpkiSha256, leafPin);
  assert.equal(calls[0].ca, caPem);
  assert.equal(calls[0].host, '127.0.0.1');
  assert.equal(calls[0].port, Number(new URL(approvedTrust.backendUrl).port));
  assert.equal(calls[0].path, '/api/v1/panel/meta');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
  await assert.rejects(() => transport.getInstance(OTHER), (e) => e.code === 'INSTANCE_FORBIDDEN');
  assert.equal(calls.length, 1, 'denied local ACL must not issue a request');
});

test('corrupt binding/expiry fail closed; clear removes record', async () => {
  const credentials = fakeCredentials();
  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { ...baselinePayload, token: 'short' } });
  const transport = createPairedPinnedTransport({ credentials, approvedTrust, now: () => NOW });
  await assert.rejects(() => transport.meta(), (e) => e instanceof PairedTransportError && ['BINDING_CORRUPT', 'BINDING_TRUST_MISMATCH'].includes(e.code));
  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: { ...baselinePayload, expiresAtMs: NOW - 1 } });
  await assert.rejects(() => transport.meta(), (e) => e.code === 'BINDING_EXPIRED');
  credentials.records.set(PANEL_GRANT_KEY, { kind: 'grant', payload: baselinePayload });
  await transport.clearBinding();
  assert.equal(credentials.records.has(PANEL_GRANT_KEY), false);
  assert.equal((await transport.publicState()).configured, false);
});
