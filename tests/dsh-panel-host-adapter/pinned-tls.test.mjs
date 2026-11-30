// Round14 detached pinned-TLS prototype tests: local temporary HTTPS only.
// No plugin/profile/credentials/production listener; no external network.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { pinnedTlsRequest, spkiPinForCertificate, PinnedTlsError } from './pinned-tls.mjs';

let dir;
let ca;
let ca2;
let cert1;
let key1;
let cert2;
let key2;
let pin1;
let servers = [];

function openssl(args) { execFileSync('/usr/bin/openssl', args, { cwd: dir, stdio: 'pipe' }); }
function makeCert(name) {
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`]);
  fs.writeFileSync(path.join(dir, `${name}.cnf`), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
  openssl(['x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.cnf`]);
  return { cert: fs.readFileSync(path.join(dir, `${name}.crt`)), key: fs.readFileSync(path.join(dir, `${name}.key`)) };
}
function startHttpsServer(tlsMaterial, handler) {
  const state = { requests: 0, authHeaders: [], bodies: [], connections: 0, sessionReused: [], tlsErrors: 0 };
  const server = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, (req, res) => {
    state.requests += 1;
    state.authHeaders.push(req.headers.authorization ?? null);
    state.sessionReused.push(req.socket.isSessionReused?.() ?? false);
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      state.bodies.push(Buffer.concat(chunks).toString('utf8'));
      handler(req, res);
    });
  });
  server.on('connection', () => { state.connections += 1; });
  server.on('tlsClientError', () => { state.tlsErrors += 1; });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, state, port: server.address().port,
  })));
}
function closeServer(entry) {
  if (entry === undefined) return Promise.resolve();
  return new Promise((resolve) => { entry.server.close(() => resolve()); entry.server.closeAllConnections?.(); });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-pinned-tls-'));
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=MC-Pinned-Test-CA']);
  const other = path.join(dir, 'other'); fs.mkdirSync(other);
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca2.key', '-out', 'ca2.crt', '-days', '1', '-subj', '/CN=Other-CA'], { cwd: dir, stdio: 'pipe' });
  ca = fs.readFileSync(path.join(dir, 'ca.crt'));
  ca2 = fs.readFileSync(path.join(dir, 'ca2.crt'));
  const one = makeCert('leaf1');
  const two = makeCert('leaf2');
  cert1 = one.cert; key1 = one.key; cert2 = two.cert; key2 = two.key;
  pin1 = spkiPinForCertificate(cert1);
  assert.match(pin1, /^[0-9a-f]{64}$/);
  assert.equal(spkiPinForCertificate(fs.readFileSync(path.join(dir, 'leaf1.crt'))), pin1);
});

after(async () => {
  for (const entry of servers) await closeServer(entry);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pinned request sends Authorization/body only over verified TLS', async () => {
  const entry = await startHttpsServer({ cert: cert1, key: key1 }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  servers.push(entry);
  const result = await pinnedTlsRequest({
    expectedSpkiSha256: pin1, ca, host: '127.0.0.1', port: entry.port,
    method: 'POST', path: '/api/v1/panel/meta',
    headers: { authorization: 'Bearer ' + 'a'.repeat(64), 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { ok: true });
  assert.deepEqual(entry.state.authHeaders, ['Bearer ' + 'a'.repeat(64)]);
  assert.deepEqual(entry.state.bodies, [JSON.stringify({ hello: 'world' })]);
  assert.equal(entry.state.sessionReused[0], false);
});

test('wrong leaf SPKI pin fails before any HTTP request/header', async () => {
  const entry = await startHttpsServer({ cert: cert2, key: key2 }, (_req, res) => { res.writeHead(200); res.end('leaked'); });
  servers.push(entry);
  await assert.rejects(() => pinnedTlsRequest({ expectedSpkiSha256: pin1, ca, host: '127.0.0.1', port: entry.port, path: '/', headers: { authorization: 'Bearer SECRET' } }), (error) => error instanceof PinnedTlsError || error.code === 'PIN_MISMATCH');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(entry.state.requests, 0, 'server must receive no HTTP request');
  assert.deepEqual(entry.state.authHeaders, []);
});

test('untrusted CA fails before any HTTP request/header', async () => {
  const entry = await startHttpsServer({ cert: cert1, key: key1 }, (_req, res) => { res.writeHead(200); res.end('leaked'); });
  servers.push(entry);
  await assert.rejects(() => pinnedTlsRequest({ expectedSpkiSha256: pin1, ca: ca2, host: '127.0.0.1', port: entry.port, path: '/', headers: { authorization: 'Bearer SECRET' } }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(entry.state.requests, 0, 'server must receive no HTTP request');
  assert.deepEqual(entry.state.authHeaders, []);
});

test('redirect is rejected and never followed; bearer only reached pinned origin', async () => {
  const target = await startHttpsServer({ cert: cert1, key: key1 }, (_req, res) => { res.writeHead(200); res.end('stolen'); });
  servers.push(target);
  const origin = await startHttpsServer({ cert: cert1, key: key1 }, (_req, res) => {
    res.writeHead(302, { location: `https://127.0.0.1:${target.port}/steal` });
    res.end();
  });
  servers.push(origin);
  await assert.rejects(() => pinnedTlsRequest({
    expectedSpkiSha256: pin1, ca, host: '127.0.0.1', port: origin.port,
    path: '/redirect', headers: { authorization: 'Bearer ORIGIN-ONLY' },
  }), (error) => error instanceof PinnedTlsError && error.code === 'PINNED_REDIRECT');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(origin.state.requests, 1, 'pinned origin saw the request');
  assert.equal(target.state.requests, 0, 'redirect target must not receive bearer or request');
});

test('no pooling/resumption: each call opens a fresh verified TLS connection', async () => {
  const entry = await startHttpsServer({ cert: cert1, key: key1 }, (_req, res) => { res.writeHead(200); res.end('ok'); });
  servers.push(entry);
  for (let i = 0; i < 2; i += 1) {
    const result = await pinnedTlsRequest({ expectedSpkiSha256: pin1, ca, host: '127.0.0.1', port: entry.port, path: '/' });
    assert.equal(result.status, 200);
  }
  assert.equal(entry.state.requests, 2);
  assert.equal(entry.state.connections, 2);
  assert.deepEqual(entry.state.sessionReused, [false, false]);
});

test('ordinary PKI and exact pin are both required (bad expected pin rejected early)', async () => {
  assert.throws(() => pinnedTlsRequest({ expectedSpkiSha256: 'not-a-pin', ca, port: 1, path: '/' }), (error) => error.code === 'BAD_EXPECTED_PIN');
  assert.equal(spkiPinForCertificate(cert1), pin1);
});
