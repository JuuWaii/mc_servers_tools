import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { ConfigService } from '../runtime/config-service.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { OperationService } from '../runtime/operations.js';
import { JavaService } from '../runtime/java-service.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { readEditableEula, recordDesktopConsent } from '../runtime/eula-consent.js';
import { writeCoreArtifact } from '../sources/core-write.mjs';
import { installComponent } from '../components/install.mjs';
import { pluginSettingsTranslationInput } from '../components/plugin-settings.mjs';

const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const pin = JSON.parse(fs.readFileSync(new URL('../../tests/sources/fixtures/purpur-1.21.4-2416-pin.json', import.meta.url)));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const settingId = (key) => JSON.stringify([key]);
const liveRoot = process.env.MC001_PLUGIN_TEST_CACHE;
const mojangRelative = process.env.MC001_PLUGIN_TEST_MOJANG_RELATIVE;
const live = Boolean(liveRoot && mojangRelative && process.env.MC001_AUTHORIZE_ISOLATED_PLUGIN_RUN === '1');
const pluginSha = 'fc8d4eccbf11c1e844af4527f018bbfde90c1866a9aba1bf880173a8e644cd59';

async function freePort() {
  const sock = net.createServer();
  await new Promise((resolve, reject) => sock.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = sock.address().port;
  await new Promise((resolve) => sock.close(resolve));
  return port;
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-plugin-settings-'));
  const db = openDatabase(path.join(dir, 'data', 'test.sqlite'), migrations);
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const bus = new EventBus({ bufferSize: 500 });
  const locks = new InstanceLocks({ db });
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const configService = new ConfigService({ instances, audit, bus, locks });
  const operations = new OperationService({ db, bus, audit });
  const coreReceipts = new CoreReceiptStore({ db, locks });
  const processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: dir, locks, coreReceipts });
  const services = { instances, instanceService, audit, bus, runtimes, bindings, configService, instanceLocks: locks, operations, coreReceipts, processManager };
  const primary = randomBytes(32).toString('hex');
  const reader = randomBytes(32).toString('hex');
  const unrelated = randomBytes(32).toString('hex');
  const config = { dataDir: dir, host: '127.0.0.1', port: 0, token: primary, limits: { maxBodyBytes: 1024 * 1024, headersTimeoutMs: 5000, requestTimeoutMs: 15000 } };
  const port = await freePort();
  const instance = instanceService.create({ name: 'Isolated settings acceptance', mcVersion: '1.21.4', core: 'purpur', port });
  const instanceId = instance.id;
  const root = instance.isolation.rootDir;
  const app = createApp({ config, bus, services, tokenStore: {
    verify(header) {
      if (header === `Bearer ${primary}`) return { actor: 'operator', scopes: ['read', 'operate', 'admin'], instanceIds: null };
      if (header === `Bearer ${reader}`) return { actor: 'reader', scopes: ['read'], instanceIds: [instanceId] };
      if (header === `Bearer ${unrelated}`) return { actor: 'other', scopes: ['read', 'operate'], instanceIds: [] };
      return null;
    },
    hasScope: (session, scope) => session.scopes.includes(scope),
  }, logger: { error() {}, log() {} } });
  await new Promise((resolve, reject) => app.server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    // A lost HTTP connection does not cancel the daemon's outstanding request.
    assert.ok(await waitFor(() => app.activeRequests() === 0), 'fixture HTTP handlers did not drain');
    if (processManager.status(instanceId).running) {
      const result = await processManager.stop(instanceId, { timeoutMs: 20000 }, { actor: 'test-cleanup' });
      if (!result.stopped) assert.ok(await waitFor(() => !processManager.status(instanceId).running), 'fixture still stopping');
    }
    assert.equal(processManager.status(instanceId).running, false);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = async (route, { token = primary, method = 'GET', body, ifMatch } = {}) => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    if (ifMatch) headers['if-match'] = ifMatch;
    const timeout = body?.action === 'stop' ? (body.timeoutMs ?? 15000) + 5000 : 15000;
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/instances/${instanceId}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    return { status: response.status, payload: await response.json() };
  };
  return { dir, db, root, instanceId, port, services, request, reader, unrelated };
}

function fixtureInstall(ctx, name = 'Demo', kind = 'plugin', defaults) {
  const publisher = path.join(ctx.dir, `${name}-publisher`);
  fs.mkdirSync(publisher);
  fs.writeFileSync(path.join(publisher, 'plugin.yml'), `name: ${name}\nversion: 1.0.0\nmain: fixture.NotExecuted\n`);
  const sources = ['plugin.yml'];
  if (defaults) {
    fs.writeFileSync(path.join(publisher, 'config.yml'), defaults);
    sources.push('config.yml');
  }
  const sourcePath = path.join(ctx.dir, `${name}.jar`);
  execFileSync('zip', ['-q', sourcePath, ...sources], { cwd: publisher });
  const bytes = fs.readFileSync(sourcePath);
  return installComponent({ instanceRoot: ctx.root, kind, sourcePath, fileName: `${name}.jar`, sha256: digest(bytes), size: bytes.length,
    component: { source: 'local', descriptor: { kind, format: 'bukkit', name, metadataFile: 'plugin.yml' }, project: { id: name } } });
}

const settings = (id, file) => `/components/${encodeURIComponent(id)}/settings${file === undefined ? '' : `?file=${encodeURIComponent(file)}`}`;

test('plugin settings use only the selected installed component and preserve JSON bytes outside typed changes', async (t) => {
  const ctx = await fixture(t);
  const plugin = await fixtureInstall(ctx);
  const other = await fixtureInstall(ctx, 'Other');
  const { request, root } = ctx;
  const start = await request(settings(plugin.id));
  assert.deepEqual(start, { status: 200, payload: { files: [], document: null, writable: false, canOperate: true } });
  const folder = path.join(root, 'plugins', 'Demo');
  fs.mkdirSync(folder);
  const input = '{\r\n  "active": true, \r\n  "limit": 9007199254740993,\r\n  "nested": {"password": "never-return", "other": [1,2]},\r\n  "label": "original"\r\n}\r\n';
  const local = path.join(folder, 'config.json');
  fs.writeFileSync(local, input);
  fs.mkdirSync(path.join(root, 'plugins', 'Other'));
  const foreign = path.join(root, 'plugins', 'Other', 'config.json');
  fs.writeFileSync(foreign, '{"different":false}\n');
  fs.writeFileSync(path.join(folder, 'player-data.json'), '{}\n');
  let result = await request(settings(plugin.id));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.deepEqual(result.payload.files, ['config.json']);
  assert.equal(result.payload.writable, true);
  assert.doesNotMatch(JSON.stringify(result.payload), /never-return|different|player-data/);
  const doc = result.payload.document;
  assert.equal(doc.fields.find((field) => field.key === 'limit').value, '9007199254740993');
  assert.equal(doc.fields.find((field) => field.key === 'other').kind, 'unsupported');
  assert.equal(doc.fields.find((field) => field.key === 'password').sensitive, true);
  const edit = (choices, options = {}) => request(settings(plugin.id, 'config.json'), { method: 'PATCH', ifMatch: doc.etag, body: { changes: choices }, ...options });
  const changed = [{ id: settingId('active'), value: false }, { id: settingId('limit'), value: '9007199254740994' }];
  assert.equal((await request(settings(plugin.id), { token: ctx.reader })).payload.writable, false);
  assert.equal((await request(settings(plugin.id), { token: ctx.unrelated })).status, 403);
  assert.equal((await edit(changed, { token: ctx.reader })).status, 403);
  assert.equal((await edit(changed, { ifMatch: undefined })).status, 412);
  assert.equal((await edit([{ id: '["nested","password"]', value: 'reject' }])).status, 400);
  assert.equal((await edit([{ id: settingId('limit'), value: '9\n9' }])).status, 400);
  assert.equal((await request(settings(plugin.id, '../Other/config.json'))).status, 400);
  assert.equal((await request(settings(plugin.id, 'player-data.json'))).status, 400);
  assert.equal((await request(settings(other.id))).payload.document.fields[0].key, 'different');
  const lease = await ctx.services.instanceLocks.acquire(ctx.instanceId, { purpose: 'start', operationId: 'fixture-start' });
  try { assert.equal((await edit(changed)).status, 409); }
  finally { await lease.release(); }
  try {
    ctx.services.instances.setState(ctx.instanceId, 'running', null, Date.now());
    assert.equal((await request(settings(plugin.id))).payload.writable, false);
    assert.equal((await edit(changed)).status, 409);
  } finally { ctx.services.instances.setState(ctx.instanceId, 'stopped', null, Date.now()); }
  fs.symlinkSync(foreign, path.join(folder, 'config.yml'));
  fs.linkSync(foreign, path.join(folder, 'config.yaml'));
  for (const ext of ['config.yml', 'config.yaml']) assert.equal((await request(settings(plugin.id, ext))).status, 403);
  assert.deepEqual((await request(settings(plugin.id))).payload.files, ['config.json']);
  fs.unlinkSync(path.join(folder, 'config.yaml'));
  result = await edit(changed);
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.restartRequired, true);
  assert.equal(fs.readFileSync(local, 'utf8'), input.replace('"active": true', '"active": false').replace('9007199254740993', '9007199254740994'));
  assert.equal(fs.readFileSync(foreign, 'utf8'), '{"different":false}\n');
  assert.equal((await edit(changed)).status, 412);
  const indexFile = path.join(root, '.mc-components', 'index.json');
  const index = fs.readFileSync(indexFile, 'utf8');
  const changedIndex = JSON.parse(index);
  changedIndex.components[plugin.id].descriptor.name = 'Other';
  fs.writeFileSync(indexFile, JSON.stringify(changedIndex));
  const wrongFolder = await request(settings(plugin.id));
  assert.equal(wrongFolder.status, 409);
  assert.equal(wrongFolder.payload.error.code, 'PLUGIN_SETTINGS_UNTRUSTED');
  fs.writeFileSync(indexFile, index);
  fs.writeFileSync(path.join(root, plugin.path), 'altered');
  assert.equal((await request(settings(plugin.id))).status, 412);
});

test('YAML syntax is fail closed and a mod record cannot claim a plugin directory', async (t) => {
  const ctx = await fixture(t);
  const plugin = await fixtureInstall(ctx);
  const mod = await fixtureInstall(ctx, 'MyMod', 'mod');
  const folder = path.join(ctx.root, 'plugins', 'Demo');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'config.yml'), 'other: &v never-return\ntoken: *v\n');
  const { status, payload } = await ctx.request(settings(plugin.id));
  assert.equal(status, 200);
  assert.equal(payload.writable, false);
  assert.match(payload.document.readOnlyReason, /别名/);
  assert.doesNotMatch(JSON.stringify(payload), /never-return/);
  assert.equal((await ctx.request(settings(mod.id))).status, 404);
});

test('generic translation provenance intersects verified publisher keys and current scalar types only', async (t) => {
  const ctx = await fixture(t);
  const plugin = await fixtureInstall(ctx, 'Bundled', 'plugin', '# publisher comment must stay local\nshared-key: true\nwrong-type: false\nmissing: true\nsecret-token: sample\n');
  const folder = path.join(ctx.root, 'plugins', 'Bundled');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'config.yml'), '# instance comment must stay local\nshared-key: false\nwrong-type: hello\ninstance-only: true\nsecret-token: real-fixture-value\n');
  const result = await pluginSettingsTranslationInput({ services: ctx.services, instanceId: ctx.instanceId, componentId: plugin.id, file: 'config.yml' });
  assert.deepEqual(result.fields, [{ id: settingId('shared-key'), key: 'shared-key' }]);
  assert.doesNotMatch(JSON.stringify(result), /comment|fixture-value|instance-only|value|description/);
  await assert.rejects(() => pluginSettingsTranslationInput({ services: ctx.services, instanceId: ctx.instanceId, componentId: plugin.id, file: 'config.yml', ifMatch: 'stale' }), { code: 'PRECONDITION_FAILED' });
  const translationRoute = `/components/${encodeURIComponent(plugin.id)}/settings/translation?file=config.yml`;
  const view = await ctx.request(translationRoute, { ifMatch: result.etag });
  assert.equal(view.status, 200, JSON.stringify(view.payload));
  assert.equal(view.payload.pendingCount, 1);
  assert.equal((await ctx.request(translationRoute, { ifMatch: 'stale' })).status, 412);
  assert.equal((await ctx.request(translationRoute, { token: ctx.unrelated })).status, 403);
  assert.equal((await ctx.request(translationRoute, { token: ctx.reader, method: 'POST', ifMatch: result.etag, body: { action: 'disable' } })).status, 403);
});

async function waitFor(fn) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await fn();
    if (result) return result;
    await sleep(250);
  }
  return null;
}

function verifiedFile(file, expected) {
  const bytes = fs.readFileSync(file);
  assert.equal(digest(bytes), expected);
  return bytes;
}

test('live Purpur and LuckPerms generate the settings consumed by the ordinary API', { skip: !live, timeout: 150000 }, async (t) => {
  const ctx = await fixture(t);
  const { dir, db, root, instanceId, port, services, request } = ctx;
  const jdk = path.join(liveRoot, 'managed-jdks', 'temurin-21', 'Contents', 'Home', 'bin', 'java');
  const purpur = path.join(liveRoot, 'r88-purpur-1.21.4', pin.cache.blobRel);
  verifiedFile(purpur, pin.localDigest.sha256);
  const dateIndependentMojang = '1066970b09e9c671844572291c4a871cc1ac2b85838bf7004fa0e778e10f1358';
  fs.writeFileSync(path.join(root, 'cache', 'mojang_1.21.4.jar'), verifiedFile(path.resolve(liveRoot, mojangRelative), dateIndependentMojang), { flag: 'wx' });
  const javaService = new JavaService({ ...services, dataDir: dir, javaRoots: [path.join(liveRoot, 'managed-jdks')] });
  const { runtime } = javaService.importRuntime({ absPath: jdk, consentToProbeJava: true });
  assert.equal(runtime.major, 21);
  javaService.setBinding(instanceId, { runtimeId: runtime.id, confirm: true });
  fs.writeFileSync(path.join(root, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${port}\nonline-mode=false\nenforce-secure-profile=false\nenable-rcon=false\nenable-query=false\nlevel-name=world\nview-distance=3\nsimulation-distance=3\n`, { flag: 'wx' });
  const eulaPath = path.join(root, 'eula.txt');
  assert.equal(fs.readFileSync(eulaPath, 'utf8'), 'eula=false\n');
  recordDesktopConsent(db, instanceId, { eulaPath, editable: readEditableEula(eulaPath), by: 'authorized-isolated-plugin-tests', onRecorded() {} });
  const op = services.operations.create({ kind: 'core.install', instanceId });
  services.operations.start(op, (opCtx) => writeCoreArtifact({ instanceId, root, services, source: 'purpur',
    resolved: { gameVersion: '1.21.4', loader: null, javaMajor: 21, capabilities: null },
    artifact: { fileName: pin.fileName, hashes: { md5: pin.upstreamPublished.md5, sha256: pin.localDigest.sha256 }, trust: 'official', upstream: { project: 'purpur', version: '1.21.4', build: pin.build } },
    downloaded: { cachePath: purpur, sha256: pin.localDigest.sha256, sha1: pin.localDigest.sha1, size: pin.localDigest.size, finalUrl: pin.url },
    operationId: op.id, signal: opCtx.signal, beginCommit: opCtx.beginCommit, commitWarning: opCtx.commitWarning,
  }));
  await op.done;
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  const name = 'LuckPerms-Bukkit-5.5.53.jar';
  const src = path.join(liveRoot, 'acceptance', 'artifacts', 'luckperms-5.5.53', name);
  const inbox = path.join(dir, 'imports', name);
  fs.mkdirSync(path.dirname(inbox), { recursive: true });
  fs.writeFileSync(inbox, verifiedFile(src, pluginSha), { flag: 'wx' });
  const installRequest = await request('/components', { method: 'POST', body: { source: 'local', path: inbox, kind: 'plugin', trustConfirmed: true } });
  assert.equal(installRequest.status, 202, JSON.stringify(installRequest.payload));
  const component = await waitFor(async () => (await request('/components')).payload.components.find((value) => value.sha256 === pluginSha));
  assert.ok(component);
  const libs = path.join(root, 'plugins', 'LuckPerms', 'libs');
  fs.mkdirSync(libs, { recursive: true });
  const libraryCache = path.join(liveRoot, 'r52-luckperms-deps');
  const manifest = JSON.parse(verifiedFile(path.join(libraryCache, 'manifest.json'), '0f557384f05fa40c409e61df4a1f52ae047a99e5b90f559a734dfc70092597bc'));
  for (const lib of manifest.files) {
    assert.match(lib.rawFileName, /^[a-z0-9-]+-[0-9][a-z0-9.-]*\.jar$/);
    fs.writeFileSync(path.join(libs, lib.rawFileName), verifiedFile(path.join(libraryCache, lib.rawFileName), lib.sha256), { flag: 'wx' });
  }
  const file = path.join(root, 'plugins', 'LuckPerms', 'config.yml');
  assert.equal(fs.existsSync(file), false);
  assert.equal((await request(settings(component.id))).payload.document, null);
  const receipt = services.coreReceipts.getActive(instanceId);
  const started = await request('/actions', { method: 'POST', body: { action: 'start', trustJar: true, coreReceiptId: receipt.id } });
  assert.ok(started.status === 200 || started.status === 202, JSON.stringify(started.payload));
  const startedPid = services.processManager.status(instanceId).pid;
  const ready = await waitFor(() => {
    const lines = services.processManager.logBuffer(instanceId).since(0).map((item) => item.line);
    return lines.some((line) => /Done \(.+\)! For help/.test(line)) && lines.some((line) => /Successfully enabled/.test(line));
  });
  assert.equal(ready, true);
  assert.equal(await canConnect(port), true);
  const read = await request(settings(component.id));
  assert.equal(read.status, 200);
  assert.equal(read.payload.writable, false);
  const original = fs.readFileSync(file, 'utf8');
  assert.ok(original.length > 2000);
  const document = read.payload.document;
  assert.deepEqual(document.fields.find((field) => field.key === 'temporary-add-behaviour').options, ['deny', 'accumulate', 'replace']);
  assert.equal(document.fields.find((field) => field.key === 'log-notify').kind, 'boolean');
  assert.equal(document.fields.find((field) => field.key === 'sync-minutes').kind, 'number');
  const changes = [{ id: settingId('log-notify'), value: false }, { id: settingId('temporary-add-behaviour'), value: 'replace' }, { id: settingId('sync-minutes'), value: '5' }];
  const update = (etag) => request(settings(component.id, 'config.yml'), { method: 'PATCH', ifMatch: etag, body: { changes } });
  assert.equal((await update(document.etag)).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const stopped = await request('/actions', { method: 'POST', body: { action: 'stop', graceful: true, timeoutMs: 20000 } });
  assert.ok(stopped.status === 200 || stopped.status === 202, JSON.stringify(stopped.payload));
  assert.equal(stopped.payload.result.pid, startedPid);
  assert.equal(stopped.payload.result.stopped, stopped.status === 200);
  if (stopped.status === 202) assert.equal(stopped.payload.result.state, 'stopping');
  else assert.equal(stopped.payload.result.graceful, true);
  assert.ok(await waitFor(() => services.instanceService.getOrThrow(instanceId).state === 'stopped'));
  const reason = services.instanceService.getOrThrow(instanceId).stateReason;
  assert.match(reason, /^stop-save-(confirmed|unconfirmed)$/);
  assert.equal(await canConnect(port), false);
  assert.throws(() => process.kill(startedPid, 0), { code: 'ESRCH' });
  const fresh = (await request(settings(component.id))).payload;
  assert.equal(fresh.writable, true);
  const result = await update(fresh.document.etag);
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.restartRequired, true);
  assert.equal(fs.readFileSync(file, 'utf8'), original.replace(/^log-notify: true$/m, 'log-notify: false')
    .replace(/^temporary-add-behaviour: deny$/m, 'temporary-add-behaviour: "replace"').replace(/^sync-minutes: -1$/m, 'sync-minutes: 5'));
  assert.equal((await update(fresh.document.etag)).status, 412);
  const aiInput = await pluginSettingsTranslationInput({ services, instanceId, componentId: component.id, file: 'config.yml', ifMatch: result.payload.etag });
  assert.ok(aiInput.fields.some((field) => field.key === 'temporary-add-behaviour' && field.description));
  assert.ok(aiInput.fields.every((field) => !Object.hasOwn(field, 'value')));
  t.diagnostic(JSON.stringify({ plugin: name, pluginSha, coreSha: pin.localDigest.sha256, javaMajor: runtime.major, generatedBytes: Buffer.byteLength(original), launchReady: true, gracefulStop: true, stopStatus: stopped.status, saveEvidence: reason, portReleased: true, originalUneditedSpansPreserved: true }));
});

function canConnect(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.setTimeout(1000, () => { sock.destroy(); resolve(false); });
  });
}
