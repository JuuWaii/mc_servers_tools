// Isolated Chrome, the production UI build and real official downloads.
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
import { removeCached } from '../../backend/sources/cache.mjs';

const [tools, output] = process.argv.slice(2);
assert.ok(tools && output, 'usage: node tests/ui/global-library-downloads.mjs PLAYWRIGHT_PROJECT EVIDENCE_DIR');
const { chromium } = createRequire(path.join(path.resolve(tools), 'package.json'))('playwright-core');
const evidence = path.resolve(output);
fs.mkdirSync(evidence, { recursive: true });
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-global-library-live-')));
const token = randomBytes(32).toString('hex');
const main = fileURLToPath(new URL('../../backend/server/main.js', import.meta.url));
const migrations = fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url));
const daemon = spawn(process.execPath, [main], {
  cwd: data, env: { PATH: process.env.PATH, HOME: data, MC001_TOKEN: token, MC001_DATA_DIR: data, MC001_PORT: '0' },
  stdio: ['ignore', 'ignore', 'pipe'],
});
const exit = once(daemon, 'exit');
let stderr = '';
daemon.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
let browser;
let page;
let db;
let stage = 'start daemon';

function note(name, details) {
  const line = JSON.stringify({ stage: name, ...details });
  console.log(line);
  fs.appendFileSync(path.join(evidence, 'checks.ndjson'), line + '\n');
}
async function until(f, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await f();
    if (result) return result;
    await delay(200);
  }
  assert.fail(`timed out: ${stage}`);
}
try {
  const port = await until(() => {
    assert.equal(daemon.exitCode, null, stderr);
    try { return JSON.parse(fs.readFileSync(path.join(data, 'daemon.json'))).port; }
    catch { return null; }
  }, 15000);
  const base = `http://127.0.0.1:${port}`;
  const request = async (route, method = 'GET', body, status = 200) => {
    const res = await fetch(base + '/api/v1' + route, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  };
  db = openDatabase(path.join(data, 'data/mc001.sqlite'), migrations);
  const instanceCount = () => db.prepare('SELECT COUNT(*) AS n FROM instance').get().n;
  const bindingCount = () => db.prepare('SELECT COUNT(*) AS n FROM instance_java_binding').get().n;
  assert.equal(instanceCount(), 0);
  assert.equal(bindingCount(), 0);
  browser = await chromium.launch({
    executablePath: process.env.MC001_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--disable-sync', '--disable-background-networking'],
  });
  page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
  page.setDefaultTimeout(15000);
  stage = 'core UI';
  await page.goto(base + '/app/#/library/cores');
  await page.getByRole('button', { name: '会话令牌', exact: true }).click();
  await page.getByLabel('会话令牌', { exact: true }).fill(token);
  await page.getByRole('button', { name: '使用此令牌', exact: true }).click();
  await page.getByRole('button', { name: '读取官方版本' }).click();
  await page.locator('#library-core-version').selectOption('1.20.4', { timeout: 30000 });
  await page.getByRole('button', { name: '核对核心构建' }).click();
  await page.getByRole('button', { name: '确认下载核心' }).click({ timeout: 30000 });
  const cached = page.getByRole('region', { name: '已下载核心', exact: true });
  await cached.getByRole('button', { name: '重新校验' }).click({ timeout: 90000 });
  await cached.getByText('校验通过', { exact: true }).waitFor();
  const { items } = await request('/sources/core-library');
  const selected = items.find(item => item.source === 'mojang' && item.build === '1.20.4');
  assert.ok(selected?.available);
  const blob = path.join(data, 'cache/artifacts', selected.sha256, 'blob');
  assert.equal(createHash('sha1').update(fs.readFileSync(blob)).digest('hex'), '8dd1a28015f51b1803213892b50b7b4fc76e594d');
  assert.equal(instanceCount(), 0);
  assert.equal(bindingCount(), 0);
  note('empty-core-download', { sha256: selected.sha256, size: selected.size, instances: 0, bindings: 0 });
  await cached.screenshot({ path: path.join(evidence, 'core-cache.png') });

  stage = 'Purpur exact build UI';
  await page.locator('#library-core').selectOption('purpur');
  await page.getByRole('button', { name: '读取官方版本' }).click();
  await page.locator('#library-core-version').selectOption('1.21.4', { timeout: 30000 });
  const buildSelect = page.getByRole('combobox', { name: /官方构建/ });
  await buildSelect.waitFor({ timeout: 30000 });
  const available = await buildSelect.locator('option').allTextContents();
  assert.ok(available.length > 2);
  const build = available[1];
  await buildSelect.selectOption(build);
  await page.getByRole('button', { name: '核对核心构建' }).click();
  await page.getByRole('button', { name: '确认下载核心' }).click({ timeout: 30000 });
  await cached.getByText(`purpur · Minecraft 1.21.4 · 构建 ${build}`, { exact: true }).waitFor({ timeout: 90000 });
  const purpur = (await request('/sources/core-library')).items.find(item => item.source === 'purpur');
  assert.deepEqual([purpur?.gameVersion, purpur?.build, purpur?.available], ['1.21.4', build, true]);
  const md5 = createHash('md5').update(fs.readFileSync(path.join(data, 'cache/artifacts', purpur.sha256, 'blob'))).digest('hex');
  const { plan: reviewed } = await request('/sources/core-library/plan', 'POST', { source: 'purpur', gameVersion: '1.21.4', build });
  assert.equal(md5, reviewed.artifact.hashes.md5);
  assert.equal(instanceCount(), 0);
  note('empty-purpur-exact-build', { build, sha256: purpur.sha256, md5, instances: 0 });
  await cached.screenshot({ path: path.join(evidence, 'core-cache.png') });

  stage = 'Java UI';
  await page.goto(base + '/app/#/library/runtimes');
  await page.locator('#java-library-major').selectOption('17');
  const architecture = await page.locator('#java-library-architecture').inputValue();
  await page.getByRole('button', { name: '核对 Java 发行包' }).click();
  await page.getByRole('button', { name: '下载并安装 Java' }).click({ timeout: 40000 });
  await page.getByRole('region', { name: '下载官方 Java' }).getByText('Java 已安装到全局库').waitFor({ timeout: 300000 });
  const { items: runtimes } = await request('/runtimes');
  const runtime = runtimes.find(item => item.kind === 'managed' && item.major === 17 && item.arch === architecture);
  assert.ok(runtime?.sha256);
  assert.equal(instanceCount(), 0);
  assert.equal(bindingCount(), 0);
  note('empty-java-download', { runtimeId: runtime.id, arch: runtime.arch, sha256: runtime.sha256, instances: 0, bindings: 0 });
  await page.getByRole('region', { name: '下载官方 Java' }).screenshot({ path: path.join(evidence, 'java-installed.png') });

  stage = 'explicit instance reuse';
  const { instance } = await request('/instances', 'POST', { name: 'Library reuse fixture', mcVersion: '1.20.4', core: 'vanilla' }, 201);
  assert.equal(bindingCount(), 0);
  const prefix = '/instances/' + instance.id;
  await request(prefix + '/java-binding', 'PUT', { runtimeId: runtime.id, confirm: true });
  assert.equal(bindingCount(), 1);
  const { operation } = await request(prefix + '/core', 'POST', { source: 'mojang', gameVersion: '1.20.4', build: '1.20.4', confirm: true }, 202);
  await until(async () => {
    const { operation: op } = await request('/operations/' + operation.id);
    assert.notEqual(op.state, 'failed', JSON.stringify(op.error));
    return op.state === 'succeeded';
  }, 40000);
  const installed = path.join(instance.isolation.rootDir, 'server/server.jar');
  assert.equal(createHash('sha256').update(fs.readFileSync(installed)).digest('hex'), selected.sha256);
  assert.notEqual(fs.statSync(installed).ino, fs.statSync(blob).ino);
  const installedMetadata = JSON.parse(fs.readFileSync(path.join(instance.isolation.rootDir, '.mc-core.json'), 'utf8'));
  assert.equal(installedMetadata.artifact.cacheHit, true);
  note('instance-reuse', { runtimeId: runtime.id, sameCoreSha256: true, independentCopy: true, cacheHit: true });
} catch (error) {
  note('failure', { phase: stage, reason: error.message.replaceAll(token, '<redacted>') });
  if (page) {
    const visible = (await page.locator('body').innerText().catch(() => '')).replaceAll(token, '<redacted>');
    fs.writeFileSync(path.join(evidence, 'failure.txt'), visible);
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  db?.close();
  if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGTERM');
  const outcome = await Promise.race([exit, delay(20000, null, { ref: false })]);
  if (outcome?.[0] === 0) {
    const cache = path.join(data, 'cache/artifacts');
    if (fs.existsSync(cache)) {
      for (const key of fs.readdirSync(cache)) if (/^[a-f0-9]{64}$/.test(key)) await removeCached(cache, key);
    }
    fs.rmSync(data, { recursive: true, force: true });
    note('cleanup', { daemonExited: true, fixtureRemoved: true });
  }
  else {
    note('cleanup-unconfirmed', { data });
    daemon.stderr.destroy();
    daemon.unref();
    process.exitCode = 1;
  }
}
