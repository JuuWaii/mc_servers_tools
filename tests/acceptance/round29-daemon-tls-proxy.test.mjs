// Round29 R6: standalone daemon (real main.js child) with MC001_REMOTE=1,
// loopback-only listener, allowlisted Origin, and a separate loopback TLS
// reverse proxy using a one-off local CA (no system install). Target is the
// reverse-proxy integration; existing in-process tests cover pairing/SSE details.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAIN = path.join(ROOT, 'backend/server/main.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function cleanupOwnedBase(base, token) {
  const real = fs.realpathSync(base);
  const realTmp = fs.realpathSync(os.tmpdir());
  if (!real.startsWith(realTmp + path.sep) || !path.basename(real).startsWith('mc001-r29-')) throw new Error('cleanup target not owned');
  const marker = JSON.parse(fs.readFileSync(path.join(real, '.round29-owner'), 'utf8'));
  if (marker.token !== token) throw new Error('owner marker mismatch');
  fs.rmSync(real, { recursive: true, force: true });
}
async function waitChildExit(child, timeoutMs = 15000) {
  if (child.exitCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child exit timeout')), timeoutMs);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}
function runOpenSSL(cwd, args) { execFileSync('/usr/bin/openssl', args, { cwd, stdio: 'pipe' }); }
function makeCa(tlsDir) {
  fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  runOpenSSL(tlsDir, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=MC-R29-Test-CA']);
  runOpenSSL(tlsDir, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost']);
  fs.writeFileSync(path.join(tlsDir, 'san.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
  runOpenSSL(tlsDir, ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '1', '-extfile', 'san.cnf']);
}

test('real daemon remote=1 stays loopback; TLS proxy allowlisted Origin; pairing/revoke/SSE without daemon stop', async () => {
  const token = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomUUID();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r29-'));
  fs.writeFileSync(path.join(base, '.round29-owner'), JSON.stringify({ token }, null, 2) + '\n', { mode: 0o600 });
  const dataDir = path.join(base, 'manager');
  const home = path.join(base, 'home');
  const tmp = path.join(base, 'tmp');
  const tlsDir = path.join(base, 'tls');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  makeCa(tlsDir);
  const ca = fs.readFileSync(path.join(tlsDir, 'ca.crt'));
  const key = fs.readFileSync(path.join(tlsDir, 'server.key'));
  const cert = fs.readFileSync(path.join(tlsDir, 'server.crt'));

  let tlsPort = null;
  let upstream = null;
  const proxy = https.createServer({ key, cert }, (req, res) => {
    if (!upstream) { res.statusCode = 503; res.end(); return; }
    const headers = { ...req.headers, host: `127.0.0.1:${upstream.port}` };
    const up = http.request({ host: '127.0.0.1', port: upstream.port, method: req.method, path: req.url, headers }, (upres) => {
      res.writeHead(upres.statusCode ?? 502, upres.headers);
      upres.pipe(res);
    });
    up.on('error', () => { try { res.statusCode = 502; res.end(); } catch { /* ignore */ } });
    req.pipe(up);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  tlsPort = proxy.address().port;
  const origin = `https://localhost:${tlsPort}`;
  let child = null;
  try {
    child = spawn(process.execPath, [MAIN], {
      cwd: ROOT,
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: tmp,
        LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', TZ: 'Asia/Shanghai',
        MC001_DATA_DIR: dataDir, MC001_PORT: '0', MC001_TOKEN: token, MC001_SHELL_NONCE: nonce,
        MC001_REMOTE: '1', MC001_REMOTE_ORIGINS: origin,
        MC001_BACKUPS_ENABLED: '0', MC001_ALLOW_HOT_BACKUPS: '0', MC001_PANEL_CREDENTIALS: '0',
        MC001_PANEL_LISTENER: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (b) => { log += b.toString(); });
    child.stderr.on('data', (b) => { log += b.toString(); });
    let identity = null;
    for (let i = 0; i < 200; i++) {
      try {
        identity = JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon.json'), 'utf8'));
        if (identity.pid === child.pid && identity.nonce === nonce) break;
      } catch { /* wait */ }
      identity = null;
      await sleep(100);
    }
    assert.ok(identity, `daemon identity not ready: ${log}`);
    assert.equal(identity.pid, child.pid);
    assert.ok(Number.isInteger(identity.port) && identity.port > 0 && identity.port <= 65535);
    upstream = { port: identity.port };
    const loop = http.createServer((req, res) => {
      res.writeHead(501); res.end();
    });
    // Direct loopback listener address proof.
    const lsofDirect = execFileSync('lsof', ['-nP', `-iTCP:${identity.port}`, '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
    assert.match(lsofDirect, new RegExp(`n127\\.0\\.0\\.1:${identity.port}`));
    assert.doesNotMatch(lsofDirect, /\*:\d+/);
    const lsofProxy = execFileSync('lsof', ['-nP', `-iTCP:${tlsPort}`, '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
    assert.match(lsofProxy, new RegExp(`n127\\.0\\.0\\.1:${tlsPort}`));

    const direct = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = http.request({ host: '127.0.0.1', port: identity.port, path: p, method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
        let out = ''; res.on('data', (b) => out += b); res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
      });
      req.on('error', reject); if (data) req.write(data); req.end();
    });
    const viaProxy = (method, p, body, extra = {}) => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = https.request({ host: '127.0.0.1', port: tlsPort, servername: 'localhost', ca, path: p, method, headers: { origin, 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...extra } }, (res) => {
        let out = ''; res.on('data', (b) => out += b); res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
      });
      req.on('error', reject); if (data) req.write(data); req.end();
    });

    // Pairing code expired via direct admin; redeem via proxy must fail.
    const expired = await direct('POST', '/api/v1/auth/pair/code', { scopes: ['read'], ttlMs: 50 });
    assert.equal(expired.status, 201);
    await sleep(160);
    const expiredRedeem = await viaProxy('POST', '/api/v1/auth/pair', { code: expired.body.code, clientName: 'r29-expired' });
    assert.ok([400, 401, 410].includes(expiredRedeem.status), `expired code status ${expiredRedeem.status}`);

    // Wrong Origin rejected even through TLS proxy.
    const wrongOrigin = await httpsRequest({ host: '127.0.0.1', port: tlsPort, servername: 'localhost', ca, path: '/api/v1/meta', method: 'GET', headers: { origin: 'https://evil.example' } });
    assert.equal(wrongOrigin.status, 403);
    assert.equal(wrongOrigin.headers['access-control-allow-origin'], undefined);

    const code = await direct('POST', '/api/v1/auth/pair/code', { scopes: ['read'], ttlMs: 60000 });
    assert.equal(code.status, 201);
    const paired = await viaProxy('POST', '/api/v1/auth/pair', { code: code.body.code, clientName: 'r29-browser' });
    assert.equal(paired.status, 200);
    assert.match(paired.body.session.token, /^[0-9a-f]{64}$/);
    const list = await viaProxy('GET', '/api/v1/instances', null, { authorization: `Bearer ${paired.body.session.token}` });
    assert.equal(list.status, 200);

    // Reuse of a consumed pairing code must fail and must not produce a session.
    const replayPair = await viaProxy('POST', '/api/v1/auth/pair', {code:code.body.code,clientName:'r51-replay'});
    assert.ok([400,401,410].includes(replayPair.status));
    assert.equal(replayPair.body?.session,undefined);
    const deniedWrite=await viaProxy('POST','/api/v1/instances',{name:'must-not-create',mcVersion:'1.20.4',core:'vanilla'},{authorization:`Bearer ${paired.body.session.token}`});
    assert.equal(deniedWrite.status,403);
    const unchanged=await viaProxy('GET','/api/v1/instances',null,{authorization:`Bearer ${paired.body.session.token}`});
    assert.equal(unchanged.status,200);assert.deepEqual(unchanged.body,list.body);

    // SSE through TLS proxy; revoke via direct admin; stream closes; daemon stays up.
    const sse = await openSse({ port: tlsPort, ca, origin, token: paired.body.session.token });
    assert.equal(sse.status, 200);
    await sse.connected;
    const revoke = await direct('POST', '/api/v1/auth/revoke', { sessionId: paired.body.session.sessionId });
    assert.equal(revoke.status, 200);
    assert.equal(await sse.ended(), true);
    assert.match(sse.data, /"reason":"revoked"/);
    const postRevoke = await viaProxy('GET','/api/v1/instances',null,{authorization:`Bearer ${paired.body.session.token}`});
    assert.equal(postRevoke.status,401);
    const newCode = await direct('POST','/api/v1/auth/pair/code',{scopes:['read'],ttlMs:60000});
    assert.equal(newCode.status,201);
    const reconnected = await viaProxy('POST','/api/v1/auth/pair',{code:newCode.body.code,clientName:'r51-reconnect'});
    assert.equal(reconnected.status,200);
    assert.notEqual(reconnected.body.session.sessionId,paired.body.session.sessionId);
    const afterReconnect = await viaProxy('GET','/api/v1/instances',null,{authorization:`Bearer ${reconnected.body.session.token}`});
    assert.equal(afterReconnect.status,200);
    const health = await viaProxy('GET', '/api/v1/meta', null, { authorization: `Bearer ${token}` });
    assert.equal(health.status, 200, 'daemon remains running after revoke');
    assert.equal(pidAlive(child.pid), true);
    console.log('ROUND29-EVIDENCE ' + JSON.stringify({ daemonPid: child.pid, daemonPort: identity.port, tlsProxyPort: tlsPort, loopbackOnly: true, originAllowlist: true, expiredCodeRejected: true, pairingReplayRejected: true, readOnlyWriteRejected: true, readPairing: true, revokeClosesSse: true, revokedTokenRejected: true, freshPairingReconnects: true, daemonStillRunning: true, noExternalRemote: true }));
  } finally {
    const upForShutdown = upstream;
    await new Promise((resolve) => proxy.close(resolve));
    if (child) {
      try { await httpRequestDirect(upForShutdown, '/api/v1/admin/shutdown', { confirm: true }); } catch { /* ignore */ }
      try { await waitChildExit(child, 8000); } catch { child.kill('SIGTERM'); try { await waitChildExit(child, 4000); } catch { child.kill('SIGKILL'); await waitChildExit(child, 2000).catch(() => {}); } }
    }
    cleanupOwnedBase(base, token);
  }
});

function httpsRequest(opts) {
  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      let out = ''; res.on('data', (b) => out += b); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
    });
    req.on('error', reject); req.end();
  });
}
function openSse({ port, ca, origin, token }) {
  return new Promise((resolve, reject) => {
    const state = { status: null, data: '', connectedResolve: null, endedResolve: null };
    state.connected = new Promise((r) => { state.connectedResolve = r; });
    state.endedPromise = new Promise((r) => { state.endedResolve = r; });
    const req = https.request({ host: '127.0.0.1', port, servername: 'localhost', ca, path: '/api/v1/events', method: 'GET', headers: { origin, authorization: `Bearer ${token}`, accept: 'text/event-stream' } }, (res) => {
      state.status = res.statusCode;
      res.on('data', (b) => {
        state.data += b.toString();
        if (state.data.includes(': connected')) state.connectedResolve();
        if (state.data.includes('event: stream.end')) { state.endedResolve(true); res.destroy(); }
      });
      res.on('end', () => state.endedResolve(true));
      res.on('close', () => state.endedResolve(true));
      state.ended = () => Promise.race([state.endedPromise, sleep(3000).then(() => false)]);
      resolve(state);
    });
    req.on('error', reject);
    req.end();
  });
}

function httpRequestDirect(upstream, pathname, body) {
  if (!upstream) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: upstream.port, path: pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject); req.write(data); req.end();
  });
}
