// Isolated browser + production daemon + dual Vanilla 1.20.4 instances.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { CoreReceiptStore } from '../../backend/runtime/core-receipts.js';
import { recordDesktopConsent, readEditableEula } from '../../backend/runtime/eula-consent.js';
import { parseJavaProperties } from '../../backend/runtime/java-properties.js';
import { isPortAvailable, reserveLoopbackPort } from '../../backend/runtime/isolation.js';
import { queryMinecraftPlayerStatus } from '../../backend/runtime/minecraft-player-status.js';

const args = process.argv.slice(2);
assert.equal(args.length, 5, 'usage: node tests/ui/instance-port-live.mjs --authorized-isolated-game-eula JDK_HOME VANILLA_1.20.4_JAR PLAYWRIGHT_PROJECT EVIDENCE_DIR');
assert.equal(args[0], '--authorized-isolated-game-eula');
const [jdk, jar, tools] = args.slice(1, 4).map(arg => fs.realpathSync(arg));
const evidence = path.resolve(args[4]);
const { chromium } = createRequire(path.join(tools, 'package.json'))('playwright-core');
const chrome = process.env.MC001_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const bytes = fs.readFileSync(jar);
const hash = algorithm => createHash(algorithm).update(bytes).digest('hex');
const sha1 = hash('sha1');
assert.equal(sha1, '8dd1a28015f51b1803213892b50b7b4fc76e594d');
assert.equal(hash('sha256'), 'c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363');
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-instance-port-live-')));
fs.mkdirSync(evidence, { recursive: true });
const resultFile = path.join(evidence, 'results.ndjson');
fs.writeFileSync(resultFile, '', { flag: 'wx' });
const trace = (stage, detail) => {
  const record = JSON.stringify({ stage, ...detail });
  fs.appendFileSync(resultFile, record + '\n');
  console.log(record);
};
const main = fileURLToPath(new URL('../../backend/server/main.js', import.meta.url));
const migrations = fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url));
const token = randomBytes(32).toString('hex');
let daemon;
let daemonExit;
let stderr;
let apiPort;
let browser;
let db;
const inputPath = instance => path.join(instance.isolation.rootDir, 'server.properties');
const url = instance => '/instances/' + instance.id;
const configuredPort = instance => Number(parseJavaProperties(fs.readFileSync(inputPath(instance), 'utf8')).get('server-port'));
const pid = instance => db.prepare('SELECT pid FROM instance_process WHERE instance_id=?').get(instance.id)?.pid;

async function until(check, label, maxMs = 55000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(125);
  }
  assert.fail(label);
}

async function launchDaemon() {
  stderr = '';
  daemon = spawn(process.execPath, [main], { cwd: data, stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: process.env.PATH, HOME: data, MC001_DATA_DIR: data, MC001_TOKEN: token, MC001_PORT: '0', MC001_JAVA_ROOTS: jdk,
  } });
  daemonExit = once(daemon, 'exit');
  daemon.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  apiPort = await until(() => {
    assert.equal(daemon.exitCode, null, stderr);
    try { const marker = JSON.parse(fs.readFileSync(path.join(data, 'daemon.json'))); return marker.pid === daemon.pid && marker.port; }
    catch { return false; }
  }, 'daemon did not start');
}

async function closeDaemon() {
  if (!daemon) return;
  if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGTERM');
  const closed = await Promise.race([daemonExit, delay(25000, null, { ref: false })]);
  if (!closed) {
    daemon.stderr.destroy();
    daemon.unref();
    assert.fail(`Could not verify daemon exit; owned fixture retained at ${data}`);
  }
  daemon = undefined;
  assert.equal(closed[0], 0, stderr);
}

async function api(route, { method = 'GET', body, status = 200, etag } = {}) {
  const response = await fetch(`http://127.0.0.1:${apiPort}/api/v1${route}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(etag ? { 'if-match': etag } : {}) },
    ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(8000),
  });
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json));
  return json;
}
const action = (instance, body) => api(url(instance) + '/actions', { method: 'POST', body });
const getProperties = instance => api(url(instance) + '/server-properties');
const patchPort = (instance, port, etag, status) => api(url(instance) + '/server-properties', { method: 'PATCH', body: { port }, etag, status });

try {
  await launchDaemon();
  const create = async name => (await api('/instances', { method: 'POST', body: { name, mcVersion: '1.20.4', core: 'vanilla' }, status: 201 })).instance;
  const [a, b] = await Promise.all(['Port change synthetic A', 'Port control synthetic B'].map(create));
  const initialReservation = await reserveLoopbackPort();
  const nextPort = initialReservation.port;
  await initialReservation.release();
  assert.notEqual(nextPort, a.port);
  assert.notEqual(nextPort, b.port);
  const { runtime } = await api('/runtimes/import', { method: 'POST', body: { absPath: path.join(jdk, 'bin/java'), consentToProbeJava: true }, status: 201 });
  assert.equal(runtime.major, 17);
  db = openDatabase(path.join(data, 'data/mc001.sqlite'), migrations);
  const receipts = new CoreReceiptStore({ db, allowTestInsert: true });
  for (const [fixture, maximum] of [[a, 7], [b, 13]]) {
    await api(url(fixture) + '/java-binding', { method: 'PUT', body: { runtimeId: runtime.id, confirm: true } });
    const root = fixture.isolation.rootDir;
    fs.writeFileSync(path.join(root, 'server/server.jar'), bytes, { flag: 'wx' });
    fs.appendFileSync(inputPath(fixture), `level-type=minecraft:flat\nview-distance=3\nsimulation-distance=3\ngenerate-structures=false\nmax-players=${maximum}\n`);
    const eulaPath = path.join(root, 'eula.txt');
    recordDesktopConsent(db, fixture.id, { eulaPath, editable: readEditableEula(eulaPath), by: 'authorized-instance-port-fixture', onRecorded() {} });
    receipts.recordFixture({ instanceId: fixture.id, source: 'mojang', instanceCore: 'vanilla', gameVersion: fixture.mcVersion,
      artifactSha1: sha1, artifactSha256: hash('sha256'), artifactSize: bytes.length,
      artifactSourceUrl: `https://piston-data.mojang.com/v1/objects/${sha1}/server.jar` });
  }
  const start = fixture => action(fixture, { action: 'start', trustJar: true, coreReceiptId: receipts.getActive(fixture.id).id });
  const running = async (fixture, port, max) => {
    const counts = await until(() => queryMinecraftPlayerStatus(port), `No Minecraft Status on loopback ${port}`);
    assert.deepEqual(counts, { online: 0, max, reason: null });
    assert.deepEqual(await api(url(fixture) + '/port-status'), { configuredPort: port, listenPort: port, listener: 'owned' });
    return { pid: pid(fixture), port, status: counts };
  };
  await Promise.all([start(a), start(b)]);
  const [initialA, initialB] = await Promise.all([running(a, a.port, 7), running(b, b.port, 13)]);
  trace('dual-ready', { a: initialA, b: initialB });
  const beforeB = fs.readFileSync(inputPath(b));
  const beforeRunning = await getProperties(a);
  const blocked = await patchPort(a, nextPort, beforeRunning.portEdit.etag, 409);
  assert.equal(blocked.error.details.code, 'INSTANCE_PORT_REQUIRES_STOP');

  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-sync', '--disable-background-networking'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  await page.goto(`http://127.0.0.1:${apiPort}/app/#/instance/${a.id}/overview`);
  await page.getByRole('button', { name: '会话令牌', exact: true }).click();
  await page.getByLabel('会话令牌', { exact: true }).fill(token);
  await page.getByRole('button', { name: '使用此令牌', exact: true }).click();
  await page.getByRole('button', { name: '查看端口', exact: true }).click();
  const form = page.getByRole('form', { name: '服务器端口', exact: true });
  const input = form.getByLabel('实例端口', { exact: true });
  const save = form.getByRole('button', { name: '保存端口', exact: true });
  await form.getByText('请先停止实例，再修改服务器端口。').waitFor();
  assert.equal(await input.isDisabled(), true);
  await form.screenshot({ path: path.join(evidence, 'port-running.png'), animations: 'disabled' });

  assert.equal((await action(a, { action: 'stop' })).result.stopped, true);
  assert.equal(await isPortAvailable(a.port), true);
  const original = fs.readFileSync(inputPath(a), 'utf8');
  const stopped = await getProperties(a);
  assert.equal(stopped.portEdit.stopped, true);
  assert.equal((await patchPort(a, b.port, stopped.portEdit.etag, 409)).error.code, 'INSTANCE_PORT_CONFLICT');
  const outside = await reserveLoopbackPort();
  try { assert.equal((await patchPort(a, outside.port, stopped.portEdit.etag, 409)).error.code, 'INSTANCE_PORT_BUSY'); }
  finally { await outside.release(); }
  await until(async () => !(await input.isDisabled()), 'port editor did not enable after stopping');
  await input.fill('65536');
  assert.equal(await save.isDisabled(), true);
  await input.fill(String(nextPort));
  await save.click();
  await page.getByRole('region', { name: '服务器属性编辑器' }).getByText(new RegExp(`服务器端口已更改为 ${nextPort}`)).waitFor();
  await until(async () => (await api(url(a))).instance.port === nextPort && (await input.inputValue()) === String(nextPort), 'new port not shown');
  await page.getByRole('navigation', { name: '最近使用' }).getByRole('button', { name: new RegExp(`${a.name}.*${nextPort}`) }).waitFor();
  await page.locator('.instance-header').getByText(`端口 ${nextPort}`, { exact: true }).waitFor();
  assert.equal(configuredPort(a), nextPort);
  assert.equal(fs.readFileSync(inputPath(a), 'utf8'), original.replace(`server-port=${a.port}`, `server-port=${nextPort}`));
  assert.equal((await patchPort(a, a.port, stopped.portEdit.etag, 412)).error.code, 'PRECONDITION_FAILED');
  await page.screenshot({ path: path.join(evidence, 'port-saved.png'), animations: 'disabled' });

  await start(a);
  const restartedA = await running(a, nextPort, 7);
  assert.notEqual(restartedA.pid, initialA.pid);
  assert.equal(await queryMinecraftPlayerStatus(a.port), null);
  assert.equal(await isPortAvailable(a.port), true);
  const continuousB = await running(b, b.port, 13);
  assert.equal(continuousB.pid, initialB.pid);
  assert.deepEqual(fs.readFileSync(inputPath(b)), beforeB);
  trace('port-change', { a: restartedA, b: continuousB, previousPort: a.port, previousReleased: true, liveWriteDenied: true, allocatedPeerPortDenied: true, actualListenerDenied: true, staleDenied: true, peerFileUnchanged: true });

  await Promise.all([a, b].map(fixture => action(fixture, { action: 'stop' })));
  for (const port of [a.port, b.port, nextPort]) assert.equal(await isPortAvailable(port), true);
  await browser.close();
  browser = undefined;
  await closeDaemon();
  await launchDaemon();
  assert.equal((await api(url(a))).instance.port, nextPort);
  assert.equal(configuredPort(a), nextPort);
  assert.equal((await getProperties(b)).port, b.port);
  assert.equal(db.prepare('SELECT count(*) AS n FROM instance_port_change').get().n, 0);
  await start(a);
  const persistedA = await running(a, nextPort, 7);
  assert.equal(await isPortAvailable(a.port), true);
  assert.equal((await action(a, { action: 'stop' })).result.stopped, true);
  assert.equal(await isPortAvailable(nextPort), true);
  trace('daemon-restart', { a: persistedA, bPort: b.port, pendingPortChanges: 0 });
} finally {
  await browser?.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  db?.close();
  await closeDaemon();
  fs.rmSync(data, { recursive: true, force: true });
  trace('cleanup', { tempRootRemoved: !fs.existsSync(data) });
}
