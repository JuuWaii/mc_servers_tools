// Round21 production wiring fixture: real backend/server/main.js child, temp dataDir,
// fresh OpenSSL cert/key under dataDir/panel-tls, loopback only. No deploy/MC/profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { pinnedTlsRequest, spkiPinForCertificate } from '../../tests/dsh-panel-host-adapter/pinned-tls.mjs';
import { createPairedPinnedTransport } from '../../tests/dsh-panel-host-adapter/paired-pinned-transport.mjs';
import { PANEL_GRANT_KEY } from '../../tests/dsh-panel-host-adapter/adapter.mjs';
import https from 'node:https';
import net from 'node:net';
import { openDatabase } from '../db/database.js';
import { createPanelCredentialService } from '../auth/panel-credentials.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const ADMIN = randomBytes(32).toString('hex');
const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));

function openssl(cwd, args) { execFileSync('/usr/bin/openssl', args, { cwd, stdio: 'pipe' }); }
function makeTls(dir) {
  const tlsDir = path.join(dir, 'panel-tls');
  fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  openssl(tlsDir, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=MC-Panel-Prod-Test-CA', '-addext', 'basicConstraints=critical,CA:TRUE']);
  openssl(tlsDir, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1']);
  fs.writeFileSync(path.join(tlsDir, 'leaf.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  openssl(tlsDir, ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '3650', '-extfile', 'leaf.cnf']);
  fs.chmodSync(path.join(tlsDir, 'server.key'), 0o600);
  fs.chmodSync(path.join(tlsDir, 'server.crt'), 0o644);
  return {
    caPem: fs.readFileSync(path.join(tlsDir, 'ca.crt'), 'utf8'),
    leafCertPem: fs.readFileSync(path.join(tlsDir, 'server.crt'), 'utf8'),
    keyPath: path.join(tlsDir, 'server.key'),
    certPath: path.join(tlsDir, 'server.crt'),
  };
}
function baseEnv(dataDir) {
  return { ...process.env, MC001_DATA_DIR: dataDir, MC001_TOKEN: ADMIN, MC001_PORT: '0', MC001_REMOTE: '0', MC001_BACKUPS_ENABLED: '0' };
}
function spawnMain(env, flags = []) {
  const child = spawn(process.execPath, [...flags, 'server/main.js'], { cwd: path.join(REPO, 'backend'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return { child, logs: () => ({ stdout, stderr }) };
}
function waitDaemon(dataDir, timeoutMs = 15000) {
  const file = path.join(dataDir, 'daemon.json');
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try { const json = JSON.parse(fs.readFileSync(file, 'utf8')); if (json.port) return resolve(json); } catch { /* wait */ }
      if (Date.now() - start > timeoutMs) return reject(new Error('daemon.json timeout'));
      setTimeout(tick, 100);
    };
    tick();
  });
}
function waitExit(child, timeoutMs = 10000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) { resolve({ code: child.exitCode, signal: child.signalCode }); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve({ code: null, signal: 'TIMEOUT' }); }, timeoutMs);
    timer.unref?.();
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}
async function post(base, pathname, body, token, origin) {
  const response = await fetch(base + pathname, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  let json = null; try { json = await response.json(); } catch { /* empty */ }
  return { status: response.status, json };
}
async function stopMain(entry) {
  if (entry.child.exitCode === null) { try { entry.child.kill('SIGTERM'); } catch { /* ignore */ } await waitExit(entry.child); }
}
function fakeCredentials() {
  const records = new Map();
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  return {
    records,
    async readRecord(key) { return clone(records.get(key)); },
    async modifyRecord(key, mutate) { const next = await mutate(clone(records.get(key))); if (next !== undefined) records.set(key, clone(next)); return clone(records.get(key)); },
    async deleteRecord(key) { records.delete(key); },
  };
}

test('production default disabled: no panel listener, TLS or archive stack on console boot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-off-'));
  const entry = spawnMain(baseEnv(dir), ['--import', './tests/fixtures/daemon-builtins.mjs']);
  try {
    const identity = await waitDaemon(dir);
    assert.equal(identity.panel, undefined);
    assert.equal(fs.existsSync(path.join(dir, 'panel-tls')), false);
    const health = await fetch(`http://127.0.0.1:${identity.port}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    const base = 'http://127.0.0.1:' + identity.port;
    const get = async route => {
      const response = await fetch(base + '/api/v1/' + route, {
        headers: { authorization: 'Bearer ' + ADMIN },
      });
      assert.equal(response.status, 200, route);
      return response.json();
    };
    for (const route of ['meta', 'instances', 'transfers', 'runtimes', 'runtimes/library']) {
      const body = await get(route);
      if (route === 'runtimes') assert.equal(body.canDownload, true);
    }
    assert.equal(entry.logs().stdout.match(/daemon-owner-probe/g)?.length, 1);
    assert.equal(identity.lstart, execFileSync('ps', ['-p', String(entry.child.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim());
    const { status, json } = await post(base, '/api/v1/instances', { name: '试验', core: 'vanilla', mcVersion: '26.3' }, ADMIN);
    assert.equal(status, 201);
    const route = 'instances/' + json.instance.id + '/migrations';
    const history = await Promise.all([get(route), get(route)]);
    assert.deepEqual(history, [{ items: [] }, { items: [] }]);
    const uri = '/api/v1/' + route;
    assert.equal((await post(base, uri, {}, 'invalid')).status, 401);
    assert.doesNotMatch(entry.logs().stdout, /daemon-command /);
    // The legacy path must refuse direct mutation even on concurrent first use.
    const commands = await Promise.all([post(base, uri, {}, ADMIN), post(base, uri, {}, ADMIN)]);
    for (const reply of commands) {
      assert.equal(reply.status, 409);
      assert.equal(reply.json.error.details.code, 'MANAGED_GENERATION_PUBLICATION_REQUIRED');
    }
    assert.deepEqual(await get(route), { items: [] });
    const { stdout } = entry.logs();
    assert.match(stdout, /daemon-builtin node:sqlite\b/);
    assert.match(stdout, /daemon-builtin node:http\b/);
    for (const name of ['migration-service', 'managed-migration-operations']) {
      assert.equal(stdout.split('daemon-command ' + name + '.js').length - 1, 1, name);
    }
    assert.doesNotMatch(stdout, /daemon-builtin node:(tls|https|zlib)\b/);
    assert.doesNotMatch(stdout, /daemon-optional /);
  } finally {
    await stopMain(entry);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('production fault preflight: TLS required, remote forbidden, missing, symlink and weak key fail closed', async () => {
  const cases = [];
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-credonly-'));
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1' }, reason: 'PANEL_TLS_REQUIRED' });
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-remote-'));
    makeTls(dir);
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1', MC001_REMOTE: '1' }, reason: 'PANEL_REMOTE_FORBIDDEN' });
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-missing-'));
    fs.mkdirSync(path.join(dir, 'panel-tls'), { recursive: true, mode: 0o700 });
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' }, reason: 'PANEL_TLS_CERT_UNREADABLE' });
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-symlink-'));
    const tls = makeTls(dir);
    const real = path.join(dir, 'panel-tls', 'real.crt');
    fs.renameSync(tls.certPath, real);
    fs.symlinkSync(real, tls.certPath);
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' }, reason: 'PANEL_TLS_CERT_UNREADABLE' });
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-mode-'));
    const tls = makeTls(dir);
    fs.chmodSync(tls.keyPath, 0o644);
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' }, reason: 'PANEL_TLS_KEY_MODE' });
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-size-'));
    const tls = makeTls(dir);
    fs.writeFileSync(tls.certPath, tls.leafCertPem + 'x'.repeat(64 * 1024 + 1));
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' }, reason: 'PANEL_TLS_CERT_SIZE' });
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-hardlink-'));
    const tls = makeTls(dir);
    fs.linkSync(tls.certPath, path.join(dir, 'panel-tls', 'hardlink.crt'));
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' }, reason: 'PANEL_TLS_CERT_INVALID' });
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-dirlink-'));
    const real = path.join(dir, 'real-tls');
    fs.mkdirSync(real, { recursive: true, mode: 0o700 });
    openssl(real, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=DirLink-CA', '-addext', 'basicConstraints=critical,CA:TRUE']);
    openssl(real, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1']);
    fs.writeFileSync(path.join(real, 'leaf.cnf'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    openssl(real, ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '3650', '-extfile', 'leaf.cnf']);
    fs.chmodSync(path.join(real, 'server.key'), 0o600);
    fs.symlinkSync(real, path.join(dir, 'panel-tls'));
    cases.push({ dir, env: { ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' }, reason: 'PANEL_TLS_DIR_INVALID' });
  }
  try {
    for (const item of cases) {
      const entry = spawnMain(item.env);
      const result = await waitExit(entry.child);
      const logs = entry.logs();
      assert.notEqual(result.code, 0, item.reason);
      assert.equal(fs.existsSync(path.join(item.dir, 'daemon.json')), false, item.reason);
      assert.equal(logs.stderr.includes(item.dir), false, `${item.reason}: no raw path`);
      assert.equal(/BEGIN [A-Z ]*PRIVATE KEY/.test(logs.stderr), false, `${item.reason}: no key material`);
    }
  } finally {
    for (const item of cases) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

test('production TLS listener: HTTP admin mint/revoke only; pinned redeem/read/revoke; sibling grant survives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-up-'));
  const tls = makeTls(dir);
  const entry = spawnMain({ ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' });
  try {
    const identity = await waitDaemon(dir);
    assert.ok(identity.panel?.url?.startsWith('https://127.0.0.1:'));
    assert.match(identity.panel.leafSpkiSha256, /^[0-9a-f]{64}$/);
    const panelPort = identity.panel.listenerPort;
    const base = `http://127.0.0.1:${identity.port}`;
    const origin = `http://127.0.0.1:${identity.port}`;

    const a = await post(base, '/api/v1/instances', { name: 'Prod A', mcVersion: '1.21.4', core: 'paper', port: null }, ADMIN);
    const b = await post(base, '/api/v1/instances', { name: 'Prod B', mcVersion: '1.21.4', core: 'paper', port: null }, ADMIN);
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    const idA = a.json.instance.id; const idB = b.json.instance.id;

    // Admin mint over plaintext HTTP is allowed (local admin + Origin).
    const mint1 = await post(base, '/api/v1/auth/panel-credential/mint', { instanceIds: [idA], ttlMs: 60_000, hostBinding: 'prod-bind-1' }, ADMIN, origin);
    const mint2 = await post(base, '/api/v1/auth/panel-credential/mint', { instanceIds: [idA], ttlMs: 60_000, hostBinding: 'prod-bind-2' }, ADMIN, origin);
    assert.equal(mint1.status, 200); assert.equal(mint2.status, 200);

    // Server-to-server endpoints are denied on plaintext HTTP; no fallback.
    const plainRedeem = await post(base, '/api/v1/auth/panel-credential/redeem', { code: mint1.json.code, hostBinding: 'prod-bind-1' }, ADMIN);
    assert.equal(plainRedeem.status, 404);
    const plainMeta = await fetch(base + '/api/v1/panel/meta').then((r) => r.status);
    assert.equal(plainMeta, 404);
    const plainMetaAdmin = await fetch(base + '/api/v1/panel/meta', { headers: { authorization: `Bearer ${ADMIN}` } }).then((r) => r.status);
    assert.equal(plainMetaAdmin, 404);

    const redeem = async (code, hostBinding) => {
      const result = await pinnedTlsRequest({ expectedSpkiSha256: identity.panel.leafSpkiSha256, ca: tls.caPem, host: '127.0.0.1', port: panelPort, path: '/api/v1/auth/panel-credential/redeem', method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, hostBinding }) });
      assert.equal(result.status, 200);
      return JSON.parse(result.body);
    };
    const r1 = await redeem(mint1.json.code, 'prod-bind-1');
    const r2 = await redeem(mint2.json.code, 'prod-bind-2');
    assert.match(r1.token, /^[0-9a-f]{64}$/); assert.match(r2.token, /^[0-9a-f]{64}$/);

    const approvedTrust = { backendUrl: identity.panel.url, caPem: tls.caPem, caSpkiSha256: spkiPinForCertificate(tls.caPem), leafSpkiSha256: identity.panel.leafSpkiSha256 };
    const credentials = fakeCredentials();
    const transport = createPairedPinnedTransport({ credentials, approvedTrust });
    await transport.saveBinding({ code: mint1.json.code, token: r1.token, expiresAtMs: Date.now() + 60_000, instanceIds: [idA] });
    const list = await transport.listInstances();
    assert.deepEqual(list.items.map((i) => i.id), [idA]);
    await assert.rejects(() => transport.getInstance(idB), (e) => e.code === 'INSTANCE_FORBIDDEN');

    // Sibling grant 2 still works after revoking grant 1.
    const siblingMeta = await pinnedTlsRequest({ expectedSpkiSha256: identity.panel.leafSpkiSha256, ca: tls.caPem, host: '127.0.0.1', port: panelPort, path: '/api/v1/panel/meta', headers: { authorization: `Bearer ${r2.token}` } });
    assert.equal(siblingMeta.status, 200);
    const revoked = await post(base, '/api/v1/auth/panel-credential/revoke', { credentialId: r1.credentialId }, ADMIN, origin);
    assert.equal(revoked.status, 200);
    const afterRevoke = await pinnedTlsRequest({ expectedSpkiSha256: identity.panel.leafSpkiSha256, ca: tls.caPem, host: '127.0.0.1', port: panelPort, path: '/api/v1/panel/meta', headers: { authorization: `Bearer ${r1.token}` } });
    assert.equal(afterRevoke.status, 401);
    await assert.rejects(() => transport.meta());
    const siblingAfter = await pinnedTlsRequest({ expectedSpkiSha256: identity.panel.leafSpkiSha256, ca: tls.caPem, host: '127.0.0.1', port: panelPort, path: '/api/v1/panel/meta', headers: { authorization: `Bearer ${r2.token}` } });
    assert.equal(siblingAfter.status, 200);
    assert.equal(JSON.stringify(credentials.records.get(PANEL_GRANT_KEY)).includes(r1.token), true, 'private record may hold token; public state must not');
    assert.equal(JSON.stringify(await transport.publicState()).includes(r1.token), false);

    // Graceful SIGTERM: child exits, listener port closes, lock removed.
    const exitPromise = waitExit(entry.child);
    entry.child.kill('SIGTERM');
    const exited = await exitPromise;
    assert.equal(exited.code, 0);
    await assert.rejects(() => new Promise((resolve, reject) => {
      const socket = https.request({ host: '127.0.0.1', port: panelPort, path: '/health', ca: tls.caPem, timeout: 1000 }, resolve);
      socket.on('error', reject); socket.end();
    }));
    assert.equal(fs.existsSync(path.join(dir, 'runtime', 'daemon.lock')), false);
  } finally {
    await stopMain(entry);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('first TLS startup durably revokes legacy active/unused credentials in SQLite; second start preserves new grant', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-migrate-'));
  const tls = makeTls(dir);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  let db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  let service = createPanelCredentialService({ db, isInstanceAllowed: () => true });
  const active = service.mint({ actor: 'legacy', instanceIds: ['018f1d2a-0000-7000-8000-000000000001'], hostBinding: 'legacy' });
  const redeemed = service.redeem({ code: active.code, hostBinding: 'legacy' });
  const unused = service.mint({ actor: 'legacy', instanceIds: ['018f1d2a-0000-7000-8000-000000000001'], hostBinding: 'legacy' });
  db.close();

  let entry = spawnMain({ ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' });
  try {
    const identity = await waitDaemon(dir);
    db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
    const marker = db.prepare('SELECT * FROM panel_tls_mode WHERE id = 1').get();
    assert.equal(marker.mode, 'tls-v1');
    assert.ok(marker.revoked_count >= 2, 'active token and unused code counted');
    const revokedToken = db.prepare('SELECT revoked_at_ms FROM panel_credential WHERE token_hash IS NOT NULL').get();
    assert.ok(revokedToken.revoked_at_ms > 0);
    db.close();

    const me = await pinnedTlsRequest({ expectedSpkiSha256: identity.panel.leafSpkiSha256, ca: tls.caPem, host: '127.0.0.1', port: identity.panel.listenerPort, path: '/api/v1/auth/panel-credential/me', headers: { authorization: `Bearer ${redeemed.token}` } });
    assert.equal(me.status, 401, 'legacy active token revoked');
    const unusedRedeem = await pinnedTlsRequest({ expectedSpkiSha256: identity.panel.leafSpkiSha256, ca: tls.caPem, host: '127.0.0.1', port: identity.panel.listenerPort, path: '/api/v1/auth/panel-credential/redeem', method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: unused.code, hostBinding: 'legacy' }) });
    assert.equal(unusedRedeem.status, 401, 'legacy unused code revoked');
    await stopMain(entry);

    // A post-migration grant survives a later restart because the schema marker is durable.
    db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
    service = createPanelCredentialService({ db, isInstanceAllowed: () => true });
    const fresh = service.mint({ actor: 'after', instanceIds: ['018f1d2a-0000-7000-8000-000000000001'], hostBinding: 'after' });
    const freshRedeemed = service.redeem({ code: fresh.code, hostBinding: 'after' });
    db.close();
    fs.rmSync(path.join(dir, 'daemon.json'), { force: true });
    entry = spawnMain({ ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' });
    const identity2 = await waitDaemon(dir);
    const freshMe = await pinnedTlsRequest({ expectedSpkiSha256: identity2.panel.leafSpkiSha256, ca: tls.caPem, host: '127.0.0.1', port: identity2.panel.listenerPort, path: '/api/v1/auth/panel-credential/me', headers: { authorization: `Bearer ${freshRedeemed.token}` } });
    assert.equal(freshMe.status, 200, 'second start must not re-run migration');
  } finally {
    await stopMain(entry);
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('panel listener bind failure does not revoke legacy credentials', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-bindfail-'));
  makeTls(dir);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  let db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const service = createPanelCredentialService({ db, isInstanceAllowed: () => true });
  const active = service.mint({ actor: 'legacy', instanceIds: ['018f1d2a-0000-7000-8000-000000000001'], hostBinding: 'legacy' });
  const redeemed = service.redeem({ code: active.code, hostBinding: 'legacy' });
  db.close();

  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  let entry;
  try {
    assert.ok(occupiedPort >= 30000, 'ephemeral test port');
    entry = spawnMain({ ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1', MC001_PANEL_LISTENER_PORT: String(occupiedPort) });
    const result = await waitExit(entry.child);
    assert.notEqual(result.code, 0);
    db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
    const row = db.prepare('SELECT revoked_at_ms FROM panel_credential WHERE token_hash IS NOT NULL').get();
    assert.equal(row.revoked_at_ms, null, 'bind failure must not revoke');
    assert.equal(db.prepare('SELECT id FROM panel_tls_mode WHERE id = 1').get(), undefined, 'no migration marker');
  } finally {
    if (entry) await stopMain(entry);
    await new Promise((resolve) => blocker.close(resolve));
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app HTTP bind failure also does not revoke legacy credentials', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-appbind-'));
  makeTls(dir);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  let db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const service = createPanelCredentialService({ db, isInstanceAllowed: () => true });
  const active = service.mint({ actor: 'legacy', instanceIds: ['018f1d2a-0000-7000-8000-000000000001'], hostBinding: 'legacy' });
  service.redeem({ code: active.code, hostBinding: 'legacy' });
  db.close();

  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  let entry;
  try {
    assert.ok(occupiedPort >= 30000, 'ephemeral test port');
    entry = spawnMain({ ...baseEnv(dir), MC001_PORT: String(occupiedPort), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' });
    const result = await waitExit(entry.child);
    assert.notEqual(result.code, 0);
    db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
    const row = db.prepare('SELECT revoked_at_ms FROM panel_credential WHERE token_hash IS NOT NULL').get();
    assert.equal(row.revoked_at_ms, null, 'app bind failure must not revoke');
    assert.equal(db.prepare('SELECT id FROM panel_tls_mode WHERE id = 1').get(), undefined, 'no migration marker');
  } finally {
    if (entry) await stopMain(entry);
    await new Promise((resolve) => blocker.close(resolve));
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('authenticated HTTP shutdown is denied and an owned OS signal closes the TLS listener', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-panel-prod-api-shutdown-'));
  const tls = makeTls(dir);
  const entry = spawnMain({ ...baseEnv(dir), MC001_PANEL_CREDENTIALS: '1', MC001_PANEL_LISTENER: '1' });
  try {
    const identity = await waitDaemon(dir);
    const response = await fetch(`http://127.0.0.1:${identity.port}/api/v1/admin/shutdown`, {
      method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'DESKTOP_CONTROL_REQUIRED');
    assert.equal((await fetch(`http://127.0.0.1:${identity.port}/health`)).status, 200);
    entry.child.kill('SIGTERM');
    const exited = await waitExit(entry.child);
    assert.equal(exited.code, 0);
    await assert.rejects(() => new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port: identity.panel.listenerPort, path: '/health', ca: tls.caPem, timeout: 1000 }, resolve);
      req.on('error', reject); req.end();
    }));
    assert.equal(fs.existsSync(path.join(dir, 'runtime', 'daemon.lock')), false);
  } finally {
    await stopMain(entry);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('an allowlisted remote origin with admin authentication still cannot shut down the daemon', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-remote-no-shutdown-'));
  const origin = 'https://console.example.test';
  const entry = spawnMain({ ...baseEnv(dir), MC001_REMOTE: '1', MC001_REMOTE_ORIGINS: origin });
  try {
    const identity = await waitDaemon(dir);
    const url = `http://127.0.0.1:${identity.port}`;
    const meta = await fetch(url + '/api/v1/meta', { headers: { origin, authorization: `Bearer ${ADMIN}` } });
    assert.equal(meta.status, 200);
    assert.equal(meta.headers.get('access-control-allow-origin'), origin);
    assert.equal((await meta.json()).capabilities.adminShutdown, false);
    const denied = await post(url, '/api/v1/admin/shutdown', { confirm: true }, ADMIN, origin);
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'DESKTOP_CONTROL_REQUIRED');
    assert.equal((await fetch(url + '/health')).status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'runtime/desktop-control.json')), false);
  } finally {
    await stopMain(entry);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
