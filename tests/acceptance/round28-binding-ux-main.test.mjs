// Round27: real manager main.js child + two fully managed harmless READY JVMs.
// Test-only fixture (binds its configured loopback port, prints READY); no
// Minecraft worlds/EULA, no product bypass, temp dataDir only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { JavaService } from '../../backend/runtime/java-service.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { armConsent, recordConsent, CONSENT_PHRASE } from '../../backend/runtime/eula-consent.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIGRATIONS = path.join(ROOT, 'backend/db/migrations');
const MAIN = path.join(ROOT, 'backend/server/main.js');
const J17 = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/java');
const J21 = path.join(ROOT, '.local/managed-jdks/temurin-21/Contents/Home/bin/java');
const JDK21_HOME = path.join(ROOT, '.local/managed-jdks/temurin-21/Contents/Home');
const sha = (b) => createHash('sha256').update(b).digest('hex');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function listenerPids(port) {
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], { encoding: 'utf8' });
    return out.split('\n').filter((x) => x.startsWith('p')).map((x) => Number(x.slice(1))).filter(Boolean).sort((a, b) => a - b);
  } catch { return []; }
}
function procIdentity(pid) {
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], { encoding: 'utf8' }).trim(); } catch { return null; }
}
function cleanupOwnedBase(base, token) {
  const real = fs.realpathSync(base);
  const realTmp = fs.realpathSync(os.tmpdir());
  if (!real.startsWith(realTmp + path.sep) || !path.basename(real).startsWith('mc001-r27-')) throw new Error('refusing cleanup outside owned temp');
  const marker = JSON.parse(fs.readFileSync(path.join(real, '.round27-owner'), 'utf8'));
  if (marker.token !== token || fs.realpathSync(marker.base) !== real) throw new Error('owner marker mismatch');
  fs.rmSync(real, { recursive: true, force: true });
}
function treeFiles(root) {
  const lines = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full); else if (st.isFile()) lines.push({ rel: path.relative(root, full), sha256: sha(fs.readFileSync(full)), size: st.size });
    }
  };
  walk(root);
  return lines;
}
function buildFixture(base) {
  const javac = path.join(JDK21_HOME, 'bin', 'javac');
  const jar = path.join(JDK21_HOME, 'bin', 'jar');
  assert.equal(fs.realpathSync(javac).startsWith(path.join(ROOT, '.local/managed-jdks')), true, 'managed JDK21 javac');
  assert.equal(fs.realpathSync(jar).startsWith(path.join(ROOT, '.local/managed-jdks')), true, 'managed JDK21 jar');
  const dir = path.join(base, 'fixture');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'Main.java'), `import java.io.*; import java.net.*;
public class Main {
  public static void main(String[] a) throws Exception {
    int port = 0;
    try (BufferedReader r = new BufferedReader(new FileReader("server.properties"))) {
      String line; while ((line=r.readLine())!=null) if (line.startsWith("server-port=")) port=Integer.parseInt(line.substring(12).trim());
    }
    ServerSocket ss = new ServerSocket(); ss.bind(new InetSocketAddress("127.0.0.1", port));
    System.out.println("READY"); System.out.flush();
    try (BufferedReader br = new BufferedReader(new InputStreamReader(System.in))) {
      String line; while ((line=br.readLine())!=null) {
        if (line.equals("stop")) break;
        System.out.println("ECHO " + line); System.out.flush();
      }
    } finally { ss.close(); }
    System.out.println("STOPPED"); System.out.flush();
  }
}`);
  const c = spawnSync(javac, ['--release', '17', '-d', dir, path.join(dir, 'Main.java')], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  const out = path.join(dir, 'fixture.jar');
  const j = spawnSync(jar, ['cfe', out, 'Main', '-C', dir, 'Main.class'], { encoding: 'utf8' });
  assert.equal(j.status, 0, j.stderr);
  return out;
}

async function seed(token) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r27-'));
  fs.writeFileSync(path.join(base, '.round27-owner'), JSON.stringify({ token, base: fs.realpathSync(base) }, null, 2) + '\n', { mode: 0o600 });
  const dir = path.join(base, 'manager');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true, mode: 0o700 });
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const service = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const locks = new InstanceLocks({ db, bootId: `seed-${process.pid}` });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: dir, javaRoots: [path.join(ROOT, '.local/managed-jdks')] });
  const fixture = buildFixture(base);
  const fixtureBytes = fs.readFileSync(fixture);
  const fixtureSha = sha(fixtureBytes);
  const specs = [
    { name: 'r27-a', port: await freePort(), jdk: J17, major: 17 },
    { name: 'r27-b', port: await freePort(), jdk: J21, major: 21 },
  ];
  const out = [];
  for (const spec of specs) {
    const instance = service.create({ name: spec.name, mcVersion: '1.25.0', core: 'vanilla', port: spec.port });
    const root = instance.isolation.rootDir;
    fs.mkdirSync(path.join(root, 'server'), { recursive: true });
    fs.copyFileSync(fixture, path.join(root, 'server', 'server.jar'));
    fs.writeFileSync(path.join(root, '.mc-core.json'), JSON.stringify({ artifactSha256: fixtureSha, source: 'mojang', artifactGameVersion: '1.25.0' }));
    fs.writeFileSync(path.join(root, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${spec.port}\nlevel-name=world\nworld-container=.\nenable-rcon=false\nenable-query=false\n`);
    fs.writeFileSync(path.join(root, 'eula.txt'), 'eula=true\n');
    const receipt = receipts.recordFixture({
      instanceId: instance.id, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.25.0',
      artifactSha256: fixtureSha, artifactSize: fixtureBytes.length,
      artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar',
    });
    const runtime = javaService.importRuntime({ absPath: spec.jdk, consentToProbeJava: true }).runtime;
    javaService.setBinding(instance.id, { runtimeId: runtime.id, confirm: true });
    const armed = armConsent(db, instance.id, { by: 'round27-test' });
    recordConsent(db, instance.id, { nonce: armed.nonce, confirmation: CONSENT_PHRASE, by: 'round27-test', eulaPath: path.join(root, 'eula.txt') });
    out.push({ id: instance.id, root, port: spec.port, receiptId: receipt.receiptId, jdk: spec.jdk, major: spec.major });
  }
  await lockRelease(locks);
  db.close();
  return { base, dir, a: out[0], b: out[1], fixture };
}
async function lockRelease(locks) { try { await locks.releaseAll?.(); } catch { /* ignore */ } }

function minimalEnv(base, dir, token, nonce) {
  const home = path.join(base, 'home');
  const tmp = path.join(base, 'tmp');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  return {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: home, TMPDIR: tmp,
    LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', TZ: 'Asia/Shanghai',
    MC001_DATA_DIR: dir, MC001_PORT: '0', MC001_TOKEN: token, MC001_SHELL_NONCE: nonce,
    MC001_BACKUPS_ENABLED: '0', MC001_ALLOW_HOT_BACKUPS: '0', MC001_REMOTE: '0',
    MC001_PANEL_CREDENTIALS: '0', MC001_PANEL_LISTENER: '0', MC001_REMOTE_ORIGINS: '',
  };
}

async function waitChildExit(child, timeoutMs = 15000) {
  if (child.exitCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child exit timeout')), timeoutMs);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

async function startMain(base, dir, token, nonce) {
  const child = spawn(process.execPath, [MAIN], { cwd: ROOT, env: minimalEnv(base, dir, token, nonce), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (b) => { log += b.toString(); });
  child.stderr.on('data', (b) => { log += b.toString(); });
  for (let i = 0; i < 200; i++) {
    try {
      const identity = JSON.parse(fs.readFileSync(path.join(dir, 'daemon.json'), 'utf8'));
      if (identity.pid !== child.pid) throw new Error('daemon pid mismatch');
      if (!Number.isInteger(identity.port) || identity.port <= 0 || identity.port > 65535) throw new Error('daemon port invalid');
      if (identity.nonce !== nonce) throw new Error('daemon nonce mismatch');
      const baseUrl = `http://127.0.0.1:${identity.port}`;
      const r = await fetch(`${baseUrl}/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000) });
      if (r.ok) return { child, base: baseUrl, token, nonce, log: () => log };
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  await waitChildExit(child).catch(() => {});
  throw new Error(`main child not ready: ${log}`);
  }

let ACTIVE_TOKEN = null;
async function api(base, pathname, opts = {}, token = ACTIVE_TOKEN) {
  return fetch(`${base}${pathname}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opts.headers ?? {}) },
    signal: AbortSignal.timeout(15000),
  });
}
async function json(res) { return { status: res.status, body: await res.json() }; }
async function waitFor(fn, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 120)); }
  return null;
}
async function stopMain(main) {
  main.child.kill('SIGTERM');
  try { await waitChildExit(main.child, 12000); } catch {
    try { await waitChildExit(main.child, 6000); } catch { main.child.kill('SIGKILL'); await waitChildExit(main.child, 3000).catch(() => {}); }
  }
}

test('R10 next-binding UX/API: running A stays JDK17, restart picks JDK21, B own runtime/PID/hash unchanged', async () => {
  const token = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomUUID();
  ACTIVE_TOKEN = token;
  const s = await seed(token);
  let main = null;
  try {
    main = await startMain(s.base, s.dir, token, nonce);
    const start = async (id) => json(await api(main.base, `/api/v1/instances/${id}/actions`, {
      method: 'POST', body: JSON.stringify({ action: 'start', trustJar: true, coreReceiptId: id === s.a.id ? s.a.receiptId : s.b.receiptId }),
    }));
    const stop = async (id) => api(main.base, `/api/v1/instances/${id}/actions`, {
      method: 'POST', body: JSON.stringify({ action: 'stop', timeoutMs: 10000 }),
    });
    const view = async (id) => (await (await api(main.base, `/api/v1/instances/${id}`)).json()).instance;
    const rows = async (id) => (await (await api(main.base, `/api/v1/instances/${id}/logs?cursor=0`)).json()).items;
    const waitState = (id, state) => waitFor(async () => { const v = await view(id); return v.state === state ? v : null; });
    const waitReady = (id) => waitFor(async () => (await rows(id)).some((x) => x.line === 'READY') || null);

    const sa = await start(s.a.id);
    const sb = await start(s.b.id);
    assert.equal(sa.status, 200, JSON.stringify(sa.body));
    assert.equal(sb.status, 200, JSON.stringify(sb.body));
    const pidA17 = sa.body.result.pid;
    const pidB = sb.body.result.pid;
    await waitState(s.a.id, 'running');
    await waitState(s.b.id, 'running');
    await waitReady(s.a.id);
    await waitReady(s.b.id);
    const aBefore = await view(s.a.id);
    const bBefore = await view(s.b.id);
    assert.equal(aBefore.javaBinding.version, '17.0.21+9');
    assert.equal(aBefore.javaBindingRunning.version, '17.0.21+9');
    assert.equal(bBefore.javaBinding.version, '21.0.13+9-LTS');
    assert.equal(bBefore.javaBindingRunning.version, '21.0.13+9-LTS');
    const bIdentity = procIdentity(pidB);
    const bTree = treeFiles(s.b.root).filter((x) => !x.rel.startsWith('logs/'));
    assert.deepEqual(listenerPids(s.b.port), [pidB]);

    const changed = await json(await api(main.base, `/api/v1/instances/${s.a.id}/java-binding`, {
      method: 'PUT', body: JSON.stringify({ runtimeId: bBefore.javaBinding.runtimeId, confirm: true }),
    }));
    assert.equal(changed.status, 200);
    assert.equal(changed.body.preview.affects, 'next-launch-only');
    const aRunning = await view(s.a.id);
    assert.equal(aRunning.javaBinding.version, '21.0.13+9-LTS', 'future binding 21');
    assert.equal(aRunning.javaBindingRunning.version, '17.0.21+9', 'running binding remains 17');
    assert.equal(aRunning.javaBindingRunning.fixedForProcess, true);
    assert.match(execFileSync('ps', ['-p', String(pidA17), '-o', 'command='], { encoding: 'utf8' }), /temurin-17/);
    assert.equal((await view(s.b.id)).isolation.pid, pidB);
    assert.deepEqual(listenerPids(s.b.port), [pidB]);
    assert.equal(procIdentity(pidB), bIdentity);
    assert.deepEqual(treeFiles(s.b.root).filter((x) => !x.rel.startsWith('logs/')), bTree);

    const stoppedA = await stop(s.a.id);
    assert.equal(stoppedA.status, 200);
    await waitState(s.a.id, 'stopped');
    await waitFor(() => (pidAlive(pidA17) ? null : true));
    assert.equal(pidAlive(pidA17), false);
    assert.deepEqual(listenerPids(s.a.port), []);
    assert.equal((await view(s.b.id)).isolation.pid, pidB);
    assert.deepEqual(listenerPids(s.b.port), [pidB]);

    const restarted = await start(s.a.id);
    assert.equal(restarted.status, 200);
    const pidA21 = restarted.body.result.pid;
    assert.notEqual(pidA21, pidA17);
    await waitState(s.a.id, 'running');
    await waitReady(s.a.id);
    const aAfter = await view(s.a.id);
    assert.equal(aAfter.javaBinding.version, '21.0.13+9-LTS');
    assert.equal(aAfter.javaBindingRunning.version, '21.0.13+9-LTS', 'restart picks second JDK');
    assert.match(execFileSync('ps', ['-p', String(pidA21), '-o', 'command='], { encoding: 'utf8' }), /temurin-21/);
    assert.equal((await view(s.b.id)).isolation.pid, pidB, 'B PID unchanged');
    assert.deepEqual(listenerPids(s.b.port), [pidB], 'B listener unchanged');
    assert.equal(procIdentity(pidB), bIdentity, 'B start identity unchanged');
    assert.deepEqual(treeFiles(s.b.root).filter((x) => !x.rel.startsWith('logs/')), bTree, 'B protected files unchanged');

    await stop(s.a.id);
    await stop(s.b.id);
    await waitState(s.a.id, 'stopped');
    await waitState(s.b.id, 'stopped');
    console.log('ROUND28-EVIDENCE ' + JSON.stringify({
      a: { id: s.a.id, port: s.a.port, oldRuntime: { id: aBefore.javaBinding.runtimeId, version: '17.0.21+9' }, futureRuntime: { id: aRunning.javaBinding.runtimeId, version: '21.0.13+9-LTS' }, firstPid: pidA17, restartedPid: pidA21, runningPinnedOld: true, restartPickedNew: true },
      b: { id: s.b.id, port: s.b.port, runtime: { id: bBefore.javaBinding.runtimeId, version: '21.0.13+9-LTS' }, pid: pidB, listenerExactPid: true, identitySha256: sha(bIdentity), protectedFiles: bTree.length, unchanged: true },
      noMc: true,
    }));
  } finally {
    if (main) await stopMain(main);
    cleanupOwnedBase(s.base, token);
  }
});
