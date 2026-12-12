// Isolated browser + production daemon test with fresh Vanilla 1.20.4 worlds.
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
import { armConsent, CONSENT_PHRASE, recordConsent } from '../../backend/runtime/eula-consent.js';
import { parseJavaProperties } from '../../backend/runtime/java-properties.js';

const args = process.argv.slice(2);
assert.equal(args.length, 4, 'usage: node tests/ui/online-mode-live.mjs JDK_HOME VANILLA_1.20.4_JAR PLAYWRIGHT_PROJECT EVIDENCE_DIR');
const [jdk, jar, tools] = args.slice(0, 3).map(arg => fs.realpathSync(arg));
const evidence = path.resolve(args[3]);
const { chromium } = createRequire(path.join(tools, 'package.json'))('playwright-core');
const chrome = process.env.MC001_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const bytes = fs.readFileSync(jar);
const hash = algorithm => createHash(algorithm).update(bytes).digest('hex');
const sha1 = hash('sha1');
assert.equal(sha1, '8dd1a28015f51b1803213892b50b7b4fc76e594d', 'Vanilla 1.20.4 server JAR');
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-online-mode-live-')));
fs.mkdirSync(evidence, { recursive: true });
const trace = (stage, detail) => {
  const record = JSON.stringify({ stage, ...detail });
  fs.appendFileSync(path.join(evidence, 'results.ndjson'), record + '\n');
  console.log(record);
};
const main = fileURLToPath(new URL('../../backend/server/main.js', import.meta.url));
const migrations = fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url));
const token = randomBytes(32).toString('hex');
const daemon = spawn(process.execPath, [main], { cwd: data, stdio: ['ignore', 'ignore', 'pipe'], env: {
  PATH: process.env.PATH, HOME: data, MC001_DATA_DIR: data, MC001_TOKEN: token, MC001_PORT: '0', MC001_JAVA_ROOTS: jdk,
} });
const daemonExit = once(daemon, 'exit');
let stderr = '';
daemon.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });

async function until(check, label, maxMs = 35000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(125);
  }
  assert.fail(label);
}

let browser;
let db;
let apiPort;
try {
  apiPort = await until(() => {
    assert.equal(daemon.exitCode, null, stderr);
    try {
      const identity = JSON.parse(fs.readFileSync(path.join(data, 'daemon.json')));
      return identity.pid === daemon.pid && identity.port;
    } catch { return false; }
  }, 'daemon did not start');
  const base = `http://127.0.0.1:${apiPort}`;
  const api = async (url, { method = 'GET', body, status = 200 } = {}) => {
    const response = await fetch(base + '/api/v1' + url, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(8000),
    });
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  };
  const create = async name => (await api('/instances', {
    method: 'POST', body: { name, mcVersion: '1.20.4', core: 'vanilla' }, status: 201,
  })).instance;
  const [a, b, legacy] = await Promise.all(['Online-mode synthetic A', 'Online-mode synthetic B', 'Online-mode legacy'].map(create));
  trace('create', { ports: [a.port, b.port, legacy.port], instances: [a.id, b.id, legacy.id] });
  const route = x => '/instances/' + x.id;
  const properties = x => path.join(x.isolation.rootDir, 'server.properties');
  const readProperties = x => fs.readFileSync(properties(x), 'utf8');
  const configuredMode = x => parseJavaProperties(readProperties(x)).get('online-mode');
  const requirePort = async x => assert.deepEqual(await api(route(x) + '/port-status'), {
    configuredPort: x.port, listenPort: x.port, listener: 'owned',
  });
  for (const x of [a, b, legacy]) assert.equal(configuredMode(x), 'true');
  fs.writeFileSync(properties(legacy), readProperties(legacy).replace(/^online-mode=true\n/m, ''));

  const { runtime } = await api('/runtimes/import', {
    method: 'POST', body: { absPath: path.join(jdk, 'bin/java'), consentToProbeJava: true }, status: 201,
  });
  db = openDatabase(path.join(data, 'data/mc001.sqlite'), migrations);
  const receipts = new CoreReceiptStore({ db, allowTestInsert: true });
  for (const x of [a, b]) {
    await api(route(x) + '/java-binding', { method: 'PUT', body: { runtimeId: runtime.id, confirm: true } });
    const root = x.isolation.rootDir;
    fs.writeFileSync(path.join(root, 'server/server.jar'), bytes);
    fs.appendFileSync(properties(x), 'level-type=minecraft:flat\nview-distance=3\nsimulation-distance=3\ngenerate-structures=false\n');
    const eulaPath = path.join(root, 'eula.txt');
    fs.writeFileSync(eulaPath, 'eula=true\n');
    const { nonce } = armConsent(db, x.id, { by: 'online-mode-test-fixture' });
    recordConsent(db, x.id, { nonce, confirmation: CONSENT_PHRASE, by: 'online-mode-test-fixture', eulaPath });
    receipts.recordFixture({
      instanceId: x.id, source: 'mojang', instanceCore: 'vanilla', gameVersion: x.mcVersion,
      artifactSha1: sha1, artifactSha256: hash('sha256'), artifactSize: bytes.length,
      artifactSourceUrl: `https://piston-data.mojang.com/v1/objects/${sha1}/server.jar`,
    });
  }
  const action = (x, body) => api(route(x) + '/actions', { method: 'POST', body });
  const logs = x => api(route(x) + '/logs?limit=150').then(d => d.items);
  const pid = x => db.prepare('SELECT pid FROM instance_process WHERE instance_id=?').get(x.id)?.pid;
  const ready = async (x, afterSeq, offline) => {
    const current = await until(async () => {
      const fresh = (await logs(x)).filter(row => row.seq > afterSeq);
      return fresh.some(row => row.line.includes('Done (')) && fresh;
    }, `${x.name} did not become ready`);
    const modeLog = current.find(row => row.line.includes('SERVER IS RUNNING IN OFFLINE/INSECURE MODE'));
    assert.equal(Boolean(modeLog), offline, JSON.stringify(current.map(row => row.line)));
    await requirePort(x);
    return { pid: pid(x), port: x.port, offlineWarning: Boolean(modeLog) };
  };
  const before = async x => (await logs(x)).at(-1)?.seq ?? 0;

  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-sync', '--disable-background-networking'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  const overview = x => base + '/app/#/instance/' + x.id + '/overview';
  await page.goto(overview(a));
  await page.getByRole('button', { name: '会话令牌', exact: true }).click();
  await page.getByLabel('会话令牌', { exact: true }).fill(token);
  await page.getByRole('button', { name: '使用此令牌', exact: true }).click();
  const startFromUI = async x => {
    const cursor = await before(x);
    await page.goto(overview(x));
    await page.getByRole('button', { name: '启动', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '启动实例' });
    await dialog.getByRole('checkbox', { name: /我确认信任/ }).check();
    await dialog.getByRole('button', { name: '确认启动' }).click();
    await dialog.waitFor({ state: 'hidden' });
    return cursor;
  };
  const firstCursor = await startFromUI(a);
  await action(b, { action: 'start', trustJar: true, coreReceiptId: receipts.getActive(b.id).id });
  const [aFirst, bFirst] = await Promise.all([ready(a, firstCursor, false), ready(b, 0, false)]);
  const bBefore = fs.readFileSync(properties(b));
  trace('default-start', { a: aFirst, b: bFirst });

  const openProperties = async x => {
    await page.goto(overview(x));
    await page.getByRole('tab', { name: '服务器属性', exact: true }).click();
    const region = page.getByRole('region', { name: '服务器属性编辑器' });
    await region.getByLabel('搜索属性').fill('online-mode');
    return region;
  };
  const choose = async (x, from, to) => {
    const region = await openProperties(x);
    if (x === legacy) {
      await region.getByText(/未写入文件.*游戏默认值 true/).waitFor();
      assert.equal(configuredMode(x), undefined);
      await region.getByRole('button', { name: '添加 online-mode', exact: true }).click();
      assert.equal(configuredMode(x), undefined, 'staged addition must not touch disk');
    }
    const current = region.getByRole('combobox', { name: /正版验证.*online-mode/ });
    assert.equal(await current.inputValue(), from);
    assert.match(await region.innerText(), /可能冒用玩家名.*玩家 UUID/);
    await current.selectOption(to);
    await region.getByRole('button', { name: '保存服务器属性' }).click();
    await region.getByText('已保存。下次启动时生效。').waitFor();
    assert.equal(configuredMode(x), to);
    await until(async () => (await current.count()) === 1 && await current.inputValue() === to, 'selection not refreshed');
    return region;
  };
  const region = await choose(a, 'true', 'false');
  await region.screenshot({ path: path.join(evidence, 'online-mode-offline.png'), animations: 'disabled' });
  assert.equal(pid(a), aFirst.pid);
  assert.equal(pid(b), bFirst.pid);
  assert.deepEqual(fs.readFileSync(properties(b)), bBefore);

  const restart = async (x, offline) => {
    const previousPid = pid(x);
    assert.equal((await action(x, { action: 'stop' })).result.stopped, true);
    const exited = await api(route(x) + '/port-status');
    assert.equal(exited.listener, 'free');
    const started = await ready(x, await startFromUI(x), offline);
    assert.notEqual(started.pid, previousPid);
    return started;
  };
  const offline = await restart(a, true);
  assert.equal(configuredMode(a), 'false');
  assert.equal(pid(b), bFirst.pid);
  await requirePort(b);
  trace('offline-restart', offline);

  await choose(a, 'false', 'true');
  const restored = await restart(a, false);
  assert.equal(configuredMode(a), 'true');
  await choose(legacy, 'true', 'false');
  assert.equal(pid(legacy), undefined);
  assert.equal(pid(b), bFirst.pid);
  await requirePort(b);
  assert.deepEqual(fs.readFileSync(properties(b)), bBefore);
  trace('online-restart-and-isolation', { ...restored, legacyEditable: true, peerPid: bFirst.pid, peerConfigUnchanged: true });
  await Promise.all([a, b].map(x => action(x, { action: 'stop' })));
} finally {
  await browser?.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  db?.close();
  if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGTERM');
  const exited = await Promise.race([daemonExit, delay(25000, null, { ref: false })]);
  if (!exited) {
    console.error(`Cleanup could not verify daemon exit; fixture retained at ${data}`);
    daemon.stderr.destroy();
    daemon.unref();
    process.exitCode = 1;
  } else {
    fs.rmSync(data, { recursive: true, force: true });
    trace('cleanup', { daemonExited: exited[0] === 0, apiPort });
    assert.equal(exited[0], 0, stderr);
  }
}
