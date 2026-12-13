// Runs a packaged macOS shell and two fresh Vanilla worlds in a temporary data directory.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { armConsent, CONSENT_PHRASE, recordConsent } from '../../backend/runtime/eula-consent.js';

const [app, java, jar] = process.argv.slice(2).map(arg => fs.realpathSync(arg));
assert.ok(app && java && jar, 'usage: node process-ports-smoke.mjs BlockIsle.app JDK/bin/java vanilla-1.20.4/server.jar');
const bytes = fs.readFileSync(jar);
const sha1 = createHash('sha1').update(bytes).digest('hex');
const sha256 = createHash('sha256').update(bytes).digest('hex');
assert.equal(sha1, '8dd1a28015f51b1803213892b50b7b4fc76e594d', 'Mojang Vanilla 1.20.4 test JAR');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-desktop-ports-'));
const binary = path.join(app, 'Contents/MacOS/mc001-shell');
const migrations = fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url));
const env = {
  HOME: process.env.HOME,
  PATH: '/usr/bin:/bin',
  MC001_DATA_DIR: dir,
  MC001_JAVA_ROOTS: path.dirname(path.dirname(java)),
  MC001_SHELL_SMOKE: '1',
  MC001_SHELL_SMOKE_WATCHDOG_MS: '90000',
};
const trace = (stage, detail) => console.log(JSON.stringify({ stage, ...detail }));

function launch(options) {
  const child = spawn(binary, [], { cwd: os.tmpdir(), env: { ...env, ...options }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      const stages = out.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
      resolve({ code, stages, out, err });
    });
  });
}

async function eventually(attempt, description, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await attempt();
    if (value) return value;
    await delay(125);
  }
  assert.fail(description);
}

function bind(port) {
  const server = net.createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const close = server => new Promise(resolve => server.close(resolve));
const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};

let identity;
let blocker;
let db;
try {
  const spawned = await launch({ MC001_SHELL_KEEP_DAEMON: '1' });
  assert.equal(spawned.code, 0, spawned.out + spawned.err);
  identity = JSON.parse(fs.readFileSync(path.join(dir, 'daemon.json'), 'utf8'));
  assert.equal(spawned.stages.find(item => item.stage === 'daemon-spawn').pid, identity.pid);
  const token = fs.readFileSync(path.join(dir, 'runtime/session-token'), 'utf8').trim();
  const base = `http://127.0.0.1:${identity.port}`;
  const request = async (url, { method = 'GET', data, origin } = {}) => {
    const response = await fetch(base + url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const expect = async (expected, url, options) => {
    const result = await request(url, options);
    assert.equal(result.status, expected, JSON.stringify(result.body));
    return result.body;
  };
  const create = (name, port) => expect(201, '/api/v1/instances', {
    method: 'POST', data: { name, port, mcVersion: '1.20.4', core: 'vanilla' },
  }).then(data => data.instance);
  const [a, b] = await Promise.all([create('Desktop synthetic A'), create('Desktop synthetic B', null)]);
  assert.notEqual(a.port, b.port);
  const prefix = instance => `/api/v1/instances/${instance.id}`;
  const portStatus = instance => expect(200, prefix(instance) + '/port-status');
  const action = (instance, data, status = 200) => expect(status, prefix(instance) + '/actions', { method: 'POST', data });
  const freePortStatus = instance => ({ configuredPort: instance.port, listenPort: null, listener: 'free' });
  const ownedPortStatus = instance => ({ configuredPort: instance.port, listenPort: instance.port, listener: 'owned' });
  for (const x of [a, b]) assert.deepEqual(await portStatus(x), freePortStatus(x));
  blocker = await bind(a.port);
  const { body: conflict } = await request('/api/v1/instances', {
    method: 'POST', data: { name: 'conflicted', port: a.port, mcVersion: '1.20.4', core: 'vanilla' },
  });
  assert.equal(conflict.error.code, 'INSTANCE_PORT_CONFLICT');
  const outside = await bind(0);
  try {
    const { body } = await request('/api/v1/instances', {
      method: 'POST', data: { name: 'busy', port: outside.address().port, mcVersion: '1.20.4', core: 'vanilla' },
    });
    assert.equal(body.error.code, 'INSTANCE_PORT_BUSY');
  } finally { await close(outside); }

  const { runtime } = await expect(201, '/api/v1/runtimes/import', {
    method: 'POST', data: { absPath: java, consentToProbeJava: true },
  });
  db = openDatabase(path.join(dir, 'data/mc001.sqlite'), migrations);
  const receipts = new CoreReceiptStore({ db, allowTestInsert: true });
  const startInput = new Map();
  for (const x of [a, b]) {
    await expect(200, prefix(x) + '/java-binding', { method: 'PUT', data: { runtimeId: runtime.id, confirm: true } });
    const root = x.isolation.rootDir;
    fs.writeFileSync(path.join(root, 'server/server.jar'), bytes);
    fs.appendFileSync(path.join(root, 'server.properties'), 'level-type=minecraft:flat\nview-distance=2\nsimulation-distance=3\ngenerate-structures=false\n');
    const eulaPath = path.join(root, 'eula.txt');
    fs.writeFileSync(eulaPath, 'eula=true\n');
    const armed = armConsent(db, x.id, { by: 'desktop-test-fixture' });
    recordConsent(db, x.id, { nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'desktop-test-fixture', eulaPath });
    receipts.recordFixture({
      instanceId: x.id, source: 'mojang', instanceCore: 'vanilla', gameVersion: x.mcVersion,
      artifactSha256: sha256, artifactSha1: sha1, artifactSize: bytes.length,
      artifactSourceUrl: `https://piston-data.mojang.com/v1/objects/${sha1}/server.jar`,
    });
    startInput.set(x.id, { action: 'start', trustJar: true, coreReceiptId: receipts.getActive(x.id).id });
  }

  // A plausible row for an unrelated live process is no authority to signal it.
  const foreign = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
  await new Promise((resolve, reject) => { foreign.once('spawn', resolve); foreign.once('error', reject); });
  try {
    db.prepare(`INSERT INTO instance_process (instance_id, pid, start_token, bound_java_path, started_at_ms)
      VALUES (?, ?, ?, ?, ?)`).run(a.id, foreign.pid, 'unverified-test-fixture', java, Date.now());
    const blocked = await launch({ MC001_SHELL_SMOKE_STOP_AND_QUIT: '1' });
    const refusal = blocked.stages.find(item => item.stage === 'stop-daemon')?.report;
    assert.equal(blocked.code, 9, blocked.out + blocked.err);
    assert.equal(refusal.reason, 'process-exit-unconfirmed');
    assert.ok(refusal.unverified.some(item => item.pid === foreign.pid));
    assert.ok(alive(foreign.pid));
    assert.ok(alive(identity.pid));
    trace('foreign-process-refused', { alive: true, daemonAlive: true });
  } finally {
    db.prepare('DELETE FROM instance_process WHERE instance_id=? AND pid=?').run(a.id, foreign.pid);
    foreign.kill('SIGTERM');
  }

  const busy = await action(a, startInput.get(a.id), 409);
  assert.equal(busy.error.code, 'INSTANCE_PORT_BUSY');
  assert.deepEqual(await portStatus(a), { configuredPort: a.port, listenPort: null, listener: 'occupied-or-unavailable' });
  await close(blocker);
  blocker = null;
  trace('port-assignment', { ports: [a.port, b.port], simultaneous: true, explicitConflict: true, outsideBindRejected: true, stolenBeforeStartRejected: true });

  async function waitReady(x) {
    await eventually(async () => {
      const state = await portStatus(x);
      if (state.listener !== 'owned') return false;
      const data = await expect(200, prefix(x) + '/logs?limit=40');
      return data.items.some(item => item.line.includes('Done ('));
    }, `no ready console or owned listener for ${x.name}`);
    assert.deepEqual(await portStatus(x), ownedPortStatus(x));
  }
  const [startedA, startedB] = await Promise.all([action(a, startInput.get(a.id)), action(b, startInput.get(b.id))]);
  await Promise.all([waitReady(a), waitReady(b)]);
  const denied = await expect(403, '/api/v1/admin/shutdown', { method: 'POST', data: { confirm: true } });
  assert.equal(denied.error.code, 'DESKTOP_CONTROL_REQUIRED');
  const remoteDenied = await expect(403, '/api/v1/admin/shutdown', {
    method: 'POST', data: { confirm: true }, origin: 'https://remote.example.test',
  });
  assert.equal(remoteDenied.error.code, 'ORIGIN_REJECTED');
  assert.ok(alive(startedA.result.pid) && alive(startedB.result.pid));
  trace('http-refusals', { loopback: denied.error.code, browser: remoteDenied.error.code, bothServersAlive: true });

  assert.equal((await action(a, { action: 'stop' })).result.stopped, true);
  assert.deepEqual(await portStatus(a), freePortStatus(a));
  await close(await bind(a.port));
  assert.deepEqual(await portStatus(b), ownedPortStatus(b));
  const restartedA = await action(a, startInput.get(a.id));
  await waitReady(a);
  assert.notEqual(restartedA.result.pid, startedA.result.pid);
  trace('server-restart', { configuredPort: a.port, releasedOnStop: true, unchangedOnRestart: true, otherServerListening: true });

  const stopped = await launch({ MC001_SHELL_SMOKE_STOP_AND_QUIT: '1' });
  const native = stopped.stages.find(item => item.stage === 'stop-daemon');
  assert.equal(stopped.code, 0, stopped.out + stopped.err);
  assert.equal(stopped.stages.find(item => item.stage === 'attach').pid, identity.pid);
  assert.equal(native.channel, 'desktop-ipc');
  assert.equal(native.report.daemonExited, true);
  assert.equal(alive(identity.pid), false);
  assert.equal(native.report.servers.length, 2);
  for (const x of [a, b]) {
    const result = native.report.servers.find(item => item.instanceId === x.id);
    assert.equal(result.ownership, 'owned');
    assert.equal(result.stopped, true);
    assert.equal(result.graceful, true);
    assert.equal(result.save, 'confirmed');
    assert.equal(result.listener, 'free');
    assert.equal(result.configuredPort, x.port);
    assert.ok(!alive(result.pid));
    await close(await bind(x.port));
    assert.ok(fs.statSync(path.join(x.isolation.rootDir, 'world/level.dat')).size > 0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM instance_process').get().count, 0);
  const rows = db.prepare("SELECT actor FROM audit_log WHERE action='daemon.shutdown'").all();
  assert.ok(rows.some(row => row.actor === 'local-desktop'));
  trace('native-shutdown', { daemonExited: true, servers: native.report.servers });

  const previousPid = identity.pid;
  const relaunched = await launch({ MC001_SHELL_KEEP_DAEMON: '1' });
  assert.equal(relaunched.code, 0, relaunched.out + relaunched.err);
  identity = JSON.parse(fs.readFileSync(path.join(dir, 'daemon.json'), 'utf8'));
  assert.notEqual(identity.pid, previousPid);
  const restartedDaemonBase = `http://127.0.0.1:${identity.port}`;
  for (const x of [a, b]) {
    const response = await fetch(restartedDaemonBase + prefix(x) + '/port-status', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), freePortStatus(x));
  }
  const finalStop = await launch({ MC001_SHELL_SMOKE_STOP_AND_QUIT: '1' });
  assert.equal(finalStop.code, 0, finalStop.out + finalStop.err);
  assert.equal(alive(identity.pid), false);
  trace('daemon-restart', { configuredPortsRetained: true, bothFree: true, daemonExited: true });
} finally {
  if (blocker) await close(blocker);
  db?.close();
  if (identity && alive(identity.pid)) {
    const liveStart = execFileSync('/bin/ps', ['-p', String(identity.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
    if (liveStart === identity.lstart) process.kill(identity.pid, 'SIGTERM');
    console.error(`Fixture retained after failure: ${dir}`);
  } else if (identity) {
    fs.rmSync(dir, { recursive: true, force: true });
  } else {
    console.error(`Fixture retained before daemon identity was confirmed: ${dir}`);
  }
}
