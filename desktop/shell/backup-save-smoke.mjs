// Uses an isolated bundled backend and the real AppKit/WKWebView save flow.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildLevelDat } from '../../tests/storage/lib/nbt.mjs';

const [appPath, outputPath, browserTools] = process.argv.slice(2);
assert.ok(appPath && outputPath, 'usage: node desktop/shell/backup-save-smoke.mjs APP EVIDENCE_DIR [PLAYWRIGHT_PROJECT]');
const app = fs.realpathSync(appPath);
const output = path.resolve(outputPath);
fs.mkdirSync(output, { recursive: true });
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-backup-save-')));
const identityPath = path.join(data, 'daemon.json');
const baseEnv = { PATH: '/usr/bin:/bin', MC001_DATA_DIR: data, MC001_PORT: '0', MC001_BACKUPS_ENABLED: '1' };
let backend;
let shell;
let shellDaemon;
let browser;
let result = {};
const report = (stage, facts) => {
  result[stage] = facts;
  fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify(result, null, 2) + '\n');
};

async function until(check, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(70);
  }
  throw Error('Timed out: ' + label);
}

function start(binary, args, env) {
  const child = spawn(binary, args, { cwd: data, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const capture = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { capture.stdout += chunk; });
  child.stderr.on('data', chunk => { capture.stderr += chunk; });
  return { child, capture, exit: once(child, 'exit') };
}

function identity() {
  try { return JSON.parse(fs.readFileSync(identityPath)); }
  catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function boot() {
  backend = start(path.join(app, 'Contents/Resources/runtime/node'),
    [path.join(app, 'Contents/Resources/backend/server/main.js')], baseEnv);
  const { port } = await until(() => {
    assert.equal(backend.child.exitCode, null, backend.capture.stderr);
    const row = identity();
    return row?.pid === backend.child.pid && row;
  }, 'bundled backend');
  const token = fs.readFileSync(path.join(data, 'runtime/session-token'), 'utf8').trim();
  const origin = `http://127.0.0.1:${port}`;
  const request = async (route, { method = 'GET', content, status = 200 } = {}) => {
    const binary = Buffer.isBuffer(content);
    const response = await fetch(origin + '/api/v1' + route, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': binary ? 'application/gzip' : 'application/json' },
      ...(content && { body: binary ? content : JSON.stringify(content) }),
    });
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  };
  return { token, origin, request };
}

async function stop(run) {
  if (!run) return;
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGTERM');
  const exit = await Promise.race([run.exit, delay(20000, null, { ref: false })]);
  assert.deepEqual(exit, [0, null], run.capture.stderr);
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = file => hash(fs.readFileSync(file));

try {
  const initial = await boot();
  async function seed(name) {
    const { instance } = await initial.request('/instances', {
      method: 'POST', content: { name, core: 'vanilla', mcVersion: '1.21.4' }, status: 201,
    });
    const root = instance.isolation.rootDir;
    assert.ok(root.startsWith(path.join(data, 'instances') + path.sep));
    const world = path.join(root, 'world');
    const region = path.join(world, 'region/r.0.0.mca');
    fs.mkdirSync(path.dirname(region), { recursive: true });
    fs.mkdirSync(path.join(world, '空目录'));
    fs.writeFileSync(path.join(world, 'level.dat'), buildLevelDat({ levelName: name, versionName: '1.21.4', dataVersion: 4189 }));
    fs.writeFileSync(region, randomBytes(256 * 1024));
    return { instance, world, region, hash: digest(region), url: '/instances/' + instance.id };
  }
  const a = await seed('本机备份保存合成实例 A');
  const b = await seed('备份保存隔离对端 B');
  const worlds = await initial.request(a.url + '/worlds');
  const worldId = worlds.items[0].id;
  const { snapshot } = await initial.request(a.url + '/backups?sync=1', {
    method: 'POST', content: { worldId, clone: false }, status: 201,
  });
  await stop(backend);
  backend = null;
  // The seed daemon had no desktop nonce. Start a fresh shell identity while
  // preserving the seeded database and local session token.
  fs.unlinkSync(identityPath);

  shell = start(path.join(app, 'Contents/MacOS/mc001-shell'), [], {
    ...baseEnv, MC001_SHELL_SMOKE: '1', MC001_SHELL_SMOKE_BACKUP_INSTANCE: a.instance.id,
    MC001_SHELL_SMOKE_BACKUP_ID: snapshot.id, MC001_SHELL_SMOKE_CLIENT_PACK: '1',
  });
  const mark = await until(() => {
    assert.equal(shell.child.exitCode, null, shell.capture.stdout + shell.capture.stderr);
    const row = identity();
    return row && alive(row.pid) && row;
  }, 'native shell daemon');
  assert.equal(mark.cwd, data);
  shellDaemon = mark.pid;
  const outcome = await Promise.race([shell.exit, delay(90000, null, { ref: false })]);
  fs.writeFileSync(path.join(output, 'webkit.log'), shell.capture.stdout + shell.capture.stderr);
  assert.deepEqual(outcome, [0, null], shell.capture.stdout);
  await until(() => !alive(shellDaemon), 'native shell daemon cleanup');
  shellDaemon = null;
  const entries = shell.capture.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.some(record => record.stage === 'blocked-navigation'), false);
  const checks = entries.filter(record => record.stage === 'backup-save-check').map(record => record.check);
  assert.equal(checks.length, 5);
  const clientChecks = entries.filter(record => record.stage === 'client-pack-check').map(record => record.check);
  assert.equal(clientChecks.length, 11);
  const client = path.join(data, 'save-check/方屿-客户端.mrpack');
  const unpacked = execFileSync('/usr/bin/unzip', ['-Z1', client], { encoding: 'utf8' }).trim();
  assert.equal(unpacked, 'modrinth.index.json');
  const index = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', client, unpacked], { encoding: 'utf8' }));
  assert.deepEqual(index.dependencies, { minecraft: '1.21.4' });
  assert.deepEqual(index.files, []);
  report('client', { checks: clientChecks, version: index.dependencies.minecraft, bytes: fs.statSync(client).size,
    sha256: digest(client), scriptedSaveSelection: true });
  const kit = path.join(data, 'save-check/方屿-玩家套件.zip');
  const mrpack = 'BlockIsle-client-' + index.versionId.slice(0, 12) + '.mrpack';
  const kitNames = execFileSync('/usr/bin/unzip', ['-Z1', kit], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(kitNames, ['README.txt', mrpack, 'BlockIsle-Check.html', 'SHA256SUMS']);
  const readKit = entry => execFileSync('/usr/bin/unzip', ['-p', kit, entry], { maxBuffer: 8 * 1024 * 1024 });
  assert.deepEqual(readKit(mrpack), fs.readFileSync(client));
  assert.deepEqual(readKit('BlockIsle-Check.html'), fs.readFileSync(path.join(app, 'Contents/Resources/frontend/dist/BlockIsle-Check.html')));
  const guide = readKit('README.txt').toString('utf8');
  assert.ok(guide.includes('1.21.4') && guide.includes(mrpack));
  assert.ok(!guide.includes(a.instance.id) && !guide.includes(data));
  assert.equal(readKit('SHA256SUMS').toString('utf8'), kitNames.slice(0, 3).map(file => hash(readKit(file)) + '  ' + file + '\n').join(''));
  assert.ok(!fs.existsSync(path.join(data, 'save-check/wrong.mrpack')));
  report('kit', { scriptedSaveSelection: true, files: kitNames, bytes: fs.statSync(kit).size,
    sha256: digest(kit), identicalPack: true, identicalChecker: true, checksums: true });
  const file = path.join(data, 'save-check/saved-测试.tar.gz');
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 3).toString('hex'), '1f8b08');
  report('native', { checks, scriptedSaveSelection: true, bytes: bytes.length, sha256: hash(bytes), daemonExited: true });

  const reimport = await boot();
  fs.writeFileSync(a.region, 'changed after export');
  const { snapshot: uploaded } = await reimport.request(a.url + '/backups/import?worldId=' + worldId, {
    method: 'POST', content: bytes, status: 201,
  });
  assert.equal(uploaded.state, 'ready');
  assert.notEqual(digest(a.region), a.hash);
  const { restore } = await reimport.request(a.url + '/backups/' + uploaded.id + '/restore?sync=1', { method: 'POST', content: {} });
  assert.equal(restore.job.state, 'done');
  assert.ok(restore.job.preRestoreSnapshotId);
  assert.ok(fs.existsSync(path.join(a.world, '空目录')));
  assert.equal(digest(a.region), a.hash);
  assert.equal(digest(b.region), b.hash);
  report('roundTrip', { imported: true, restored: true, referenceWorldUnchanged: true, emptyDirectoryKept: true });

  if (browserTools) {
    const load = createRequire(path.join(path.resolve(browserTools), 'package.json'));
    const { chromium } = load('playwright-core');
    browser = await chromium.launch({ headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(reimport.origin + '/app/#/instance/' + a.instance.id + '/archive');
    await page.getByRole('button', { name: '会话令牌', exact: true }).click();
    await page.getByLabel('会话令牌', { exact: true }).fill(reimport.token);
    await page.getByRole('button', { name: '使用此令牌', exact: true }).click();
    const instancePanel = page.getByRole('region', { name: a.instance.name, exact: true });
    const history = instancePanel.getByRole('region', { name: '备份列表', exact: true });
    // Only the original snapshot is manual. The other records come from import and pre-restore.
    const originalBackup = history.getByRole('article').filter({
      has: page.getByText('手动备份', { exact: true }),
    });
    // A direct-to-disk save does not emit a browser download event. Simulate
    // the choice of destination in an isolated origin, then check the real
    // writable stream before exercising the separate browser fallback.
    const filename = `mc001-backup-${snapshot.id}.tar.gz`;
    const save = originalBackup.getByRole('button', { name: '下载备份', exact: true });
    await page.evaluate(() => {
      window.showSaveFilePicker = async ({ suggestedName }) => {
        const directory = await navigator.storage.getDirectory();
        return directory.getFileHandle(suggestedName, { create: true });
      };
    });
    await save.click();
    await until(() => page.evaluate(async ({ filename, size }) => {
      const root = await navigator.storage.getDirectory();
      try {
        const file = await (await root.getFileHandle(filename)).getFile();
        return file.size === size;
      } catch (error) {
        if (error.name === 'NotFoundError') return false;
        throw error;
      }
    }, { filename, size: bytes.length }), 'browser streaming save');
    const streamed = await page.evaluate(async filename => {
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle(filename)).getFile();
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
    }, filename);
    assert.equal(streamed, digest(file));
    report('stream', { scriptedSaveSelection: true, bytes: bytes.length, identical: true });
    await page.evaluate(() => { window.showSaveFilePicker = undefined; });
    const [browserFile] = await Promise.all([
      page.waitForEvent('download'),
      save.click(),
    ]);
    assert.equal(browserFile.suggestedFilename(), filename);
    const local = path.join(data, 'browser-download.tar.gz');
    await browserFile.saveAs(local);
    assert.equal(fs.readFileSync(local).subarray(0, 3).toString('hex'), '1f8b08');
    assert.equal(digest(local), digest(file));
    report('browser', { downloaded: true, bytes: fs.statSync(local).size, identical: true });
  }
} catch (error) {
  report('failure', { message: error.message });
  process.exitCode = 1;
  console.error(error.message);
} finally {
  await browser?.close();
  if (shell && shell.child.exitCode === null && shell.child.signalCode === null) {
    shell.child.kill('SIGKILL');
    await shell.exit;
  }
  if (shell) fs.writeFileSync(path.join(output, 'webkit.log'), shell.capture.stdout + shell.capture.stderr);
  if (shellDaemon && alive(shellDaemon)) {
    assert.equal(identity()?.pid, shellDaemon);
    assert.equal(identity()?.cwd, data);
    process.kill(shellDaemon, 'SIGTERM');
    await until(() => !alive(shellDaemon), 'cleanup native fixture daemon');
  }
  await stop(backend);
  fs.rmSync(data, { recursive: true, force: true });
  report('cleanup', { fixtureRemoved: true });
}
