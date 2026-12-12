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
assert.equal(args.length, 5, 'usage: node tests/ui/instance-clone-live.mjs --authorized-isolated-game-eula JDK_HOME VANILLA_1.20.4_JAR PLAYWRIGHT_PROJECT EVIDENCE_DIR');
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
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-instance-clone-live-')));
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
try {
  await launchDaemon();
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-sync', '--disable-background-networking'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  await page.goto(`http://127.0.0.1:${apiPort}/app/#/instances`);
  const authenticate = async () => {
    await page.getByRole('button', { name: '会话令牌', exact: true }).click();
    await page.getByLabel('会话令牌', { exact: true }).fill(token);
    await page.getByRole('button', { name: '使用此令牌', exact: true }).click();
  };
  await authenticate();
  const click = name => page.getByRole('button', { name, exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: '新建实例' }).click();
  const form = page.getByRole('dialog', { name: '新建实例' });
  await form.getByLabel('实例名', { exact: true }).fill('Clone source');
  await form.getByLabel('Minecraft 版本', { exact: true }).fill('1.20.4');
  await form.getByRole('combobox').selectOption('vanilla');
  await form.getByRole('button', { name: '创建实例', exact: true }).click();
  await page.getByRole('heading', { name: 'Clone source' }).waitFor();
  const [created] = (await api('/instances')).items;
  const a = (await api(url(created))).instance;
  assert.notEqual(a.port, 25565);
  const shots = async (name, width) => {
    await page.setViewportSize({ width, height: 840 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await page.evaluate(() => { const el = document.querySelector('.main'); return el.scrollWidth <= el.clientWidth + 1; }));
    await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' });
  };
  await page.getByRole('button', { name: '配置 Java', exact: true }).waitFor();
  await page.getByRole('navigation', { name: '面包屑' }).getByText('实例', { exact: true }).click();
  await page.waitForURL('**/#/instances');
  assert.equal(await page.getByText(/配置.存档等仍未实现/).count(), 0);
  await page.getByRole('navigation', { name: '最近使用' }).getByRole('button', { name: /Clone source/ }).click();
  await page.getByRole('button', { name: '配置 Java', exact: true }).waitFor();
  await shots('first-steps', 1024);
  await shots('first-steps-mobile', 390);
  await page.setViewportSize({ width: 1280, height: 900 });
  const { runtime } = await api('/runtimes/import', { method: 'POST', body: { absPath: path.join(jdk, 'bin/java'), consentToProbeJava: true }, status: 201 });
  assert.equal(runtime.major, 17);
  await click('配置 Java');
  await page.getByRole('dialog', { name: '更改 Java 绑定' }).waitFor();
  await page.getByRole('dialog').getByRole('radio').check();
  await click('保存绑定');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '配置 Java', exact: true }).waitFor({ state: 'detached' });
  await click('准备核心');
  await page.waitForFunction(() => document.activeElement?.id === 'instance-core-title' && document.activeElement.closest('details')?.open);
  await page.keyboard.press('Enter');
  db = openDatabase(path.join(data, 'data/mc001.sqlite'), migrations);
  const receipts = new CoreReceiptStore({ db, allowTestInsert: true });
  for (const [fixture, maximum] of [[a, 7]]) {
    assert.equal((await api(url(fixture))).instance.javaBinding.runtimeId, runtime.id);
    const root = fixture.isolation.rootDir;
    fs.writeFileSync(path.join(root, 'server/server.jar'), bytes, { flag: 'wx' });
    fs.appendFileSync(inputPath(fixture), `level-type=minecraft:flat\nview-distance=3\nsimulation-distance=3\ngenerate-structures=false\nmax-players=${maximum}\n`);
    const eulaPath = path.join(root, 'eula.txt');
    recordDesktopConsent(db, fixture.id, { eulaPath, editable: readEditableEula(eulaPath), by: 'authorized-instance-clone-fixture', onRecorded() {} });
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
  await click('重新检查');
  await page.getByText('启动条件已核对').waitFor();
  const launchThroughUi = async () => {
    await click('启动');
    const dialog = page.getByRole('dialog', { name: '启动实例' });
    await dialog.getByRole('checkbox', { name: /我确认信任/ }).check();
    await dialog.getByRole('button', { name: '确认启动' }).click();
  };
  const occupied = await reserveLoopbackPort(a.port);
  try {
    await launchThroughUi();
    await click('查看服务器属性');
    await page.getByRole('form', { name: '服务器端口' }).waitFor();
    trace('launch-repair', { occupiedPort: a.port, directRepair: true });
  } finally { await occupied.release(); }
  await page.getByRole('tab', { name: '概览' }).click();
  await launchThroughUi();
  const initial = await running(a, a.port, 7);
  await page.getByRole('button', { name: '复制地址' }).waitFor({ timeout: 30000 });
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: {
    writeText: async text => { window.copiedGameAddress = text; },
  } }));
  await click('复制地址');
  assert.equal(await page.evaluate(() => window.copiedGameAddress), '127.0.0.1:' + a.port);
  await page.locator('.metrics-panel').getByRole('button', { name: '刷新', exact: true }).click();
  await page.locator('.metrics-panel').getByText('0 / 7', { exact: true }).waitFor({ timeout: 16000 });
  await shots('running', 1024);
  await shots('running-mobile', 390);
  await page.setViewportSize({ width: 1280, height: 900 });
  await click('停止');
  await click('停止实例');
  await page.getByRole('button', { name: '克隆实例', exact: true }).waitFor({ timeout: 30000 });
  assert.equal(await isPortAvailable(a.port), true);
  trace('source-ready-and-stopped', initial);
  const level = fixture => path.join(fixture.isolation.rootDir, 'world/level.dat');
  const sourceBytes = fs.readFileSync(level(a));
  const before = fs.readFileSync(inputPath(a));
  await click('克隆实例');
  const dialog = page.getByRole('dialog');
  const world = dialog.getByRole('checkbox');
  assert.equal(await world.isChecked(), false);
  await dialog.getByLabel('新实例名称').fill('Clone copy');
  await dialog.getByLabel('新游戏端口').fill(String(a.port));
  assert.equal(await dialog.getByRole('button', { name: '开始克隆' }).isDisabled(), true);
  await dialog.getByLabel('新游戏端口').fill('');
  await world.press('Space');
  assert.equal(await world.isChecked(), true);
  await page.screenshot({ path: path.join(evidence, 'clone.png'), animations: 'disabled' });
  // The POST reached the server, but the browser loses the acknowledgement.
  let submitted = 0;
  await page.route('**/clone', async route => {
    submitted++;
    const response = await route.fetch();
    assert.equal(response.status(), 202);
    await route.abort();
  });
  await click('开始克隆');
  await until(() => submitted === 1, 'POST not sent');
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();
  await page.reload();
  await authenticate();
  await click('查看克隆');
  await page.getByRole('button', { name: '打开新实例' }).waitFor({ timeout: 30000 });
  await click('打开新实例');
  await page.getByRole('heading', { name: 'Clone copy', exact: true }).waitFor();
  assert.equal(submitted, 1);
  const list = (await api('/instances')).items;
  assert.equal(list.length, 2);
  const b = (await api('/instances/' + list.find(f => f.id !== a.id).id)).instance;
  assert.notEqual(b.port, a.port);
  assert.notEqual(b.port, 25565);
  assert.equal(configuredPort(b), b.port);
  assert.deepEqual(fs.readFileSync(level(b)), sourceBytes);
  assert.notEqual(fs.statSync(level(b)).ino, fs.statSync(level(a)).ino);
  assert.notEqual(receipts.getActive(a.id).id, receipts.getActive(b.id).id);
  const eulaPath = path.join(b.isolation.rootDir, 'eula.txt');
  assert.equal(fs.readFileSync(eulaPath, 'utf8'), 'eula=false\n');
  assert.deepEqual(fs.readFileSync(inputPath(a)), before);
  await page.setViewportSize({ width: 390, height: 840 });
  await page.screenshot({ path: path.join(evidence, 'clone-target.png'), animations: 'disabled' });
  trace('clone-isolated', { source: a.id, target: b.id, port: b.port, independentEula: true, lostResponseRecovered: true });
  recordDesktopConsent(db, b.id, { eulaPath, editable: readEditableEula(eulaPath), by: 'authorized-instance-clone-fixture', onRecorded() {} });
  await Promise.all([start(a), start(b)]);
  const [liveA, liveB] = await Promise.all([running(a, a.port, 7), running(b, b.port, 7)]);
  assert.notEqual(liveA.pid, liveB.pid);
  trace('dual-ready', { a: liveA, b: liveB });
  assert.equal((await action(b, { action: 'stop' })).result.stopped, true);
  assert.equal(await isPortAvailable(b.port), true);
  assert.equal((await running(a, a.port, 7)).pid, liveA.pid);
  assert.equal((await action(a, { action: 'stop' })).result.stopped, true);
  assert.equal(await isPortAvailable(a.port), true);
  trace('dual-stop', { released: true, peerUnaffected: true });
} finally {
  await browser?.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  db?.close();
  await closeDaemon();
  fs.rmSync(data, { recursive: true, force: true });
  trace('cleanup', { tempRootRemoved: !fs.existsSync(data) });
}
