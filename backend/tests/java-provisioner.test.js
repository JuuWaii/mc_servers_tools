import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import tar from 'tar-stream';

import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository, JavaBindingRepository, RuntimeRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { InstanceService } from '../runtime/instance-service.js';
import { JavaInstaller } from '../runtime/java-installer.js';
import { JavaDownloadBudget, JavaProvisioner } from '../runtime/java-provisioner.js';
import { JavaService } from '../runtime/java-service.js';
import { nativeJavaArch } from '../runtime/java.js';
import { JAVA_PROVISION_OPERATION, OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { TransferCenter, transferFor } from '../sources/transfer-center.mjs';

const migrations = fileURLToPath(new URL('../db/migrations', import.meta.url));
const architecture = nativeJavaArch();
const platform = process.platform;
const VERSION = '25.0.99+7-LTS';
const RELEASE = 'jdk-25.0.99+7';
const FILE = 'temurin-fixture.tar.gz';
const ASSET_URL = `https://github.com/adoptium/temurin25-binaries/releases/download/${encodeURIComponent(RELEASE)}/${FILE}`;
const SHASUM = `${ASSET_URL}.sha256.txt`;
const LIVE = process.env.MC001_ADOPTIUM_LIVE === '1';

async function setup(t, transport, { withTransfers = false, ...overrides } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-adoptium-test-'));
  const dbFile = path.join(root, 'mc.sqlite');
  const db = openDatabase(dbFile, migrations);
  const bus = new EventBus();
  const instances = new InstanceRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const audit = new AuditRepository(db);
  const transfers = withTransfers ? new TransferCenter(root) : null;
  const operations = new OperationService({ db, bus, audit, transfers });
  const locks = new InstanceLocks({ db });
  const context = { instances, runtimes, bindings, audit, bus, dataDir: root };
  const instanceService = new InstanceService(context);
  const javaService = new JavaService(context);
  const javaInstaller = new JavaInstaller({ ...context, operations });
  const provisioner = new JavaProvisioner({ javaService, javaInstaller, operations, locks, transport, ...overrides });
  const a = instanceService.create({ name: 'target', core: 'forge', mcVersion: '26.3', loaderVersion: '66.1.8' });
  const b = instanceService.create({ name: 'peer', core: 'vanilla', mcVersion: '1.21.4' });
  const auth = new Map([
    ['admin', { scopes: ['read', 'operate', 'admin'], actor: 'fixture-admin', instanceIds: null }],
    ['limited', { scopes: ['read', 'operate', 'admin'], actor: 'fixture-limited', instanceIds: [b.id] }],
    ['reader', { scopes: ['read'], actor: 'fixture-reader', instanceIds: [a.id] }],
    ['operator', { scopes: ['read', 'operate'], actor: 'fixture-operator', instanceIds: [a.id] }],
  ]);
  const app = createApp({
    config: { host: '127.0.0.1', port: 0, limits: { maxBodyBytes: 4096 } }, bus,
    services: { ...context, instanceService, javaService, operations, javaProvisioner: provisioner },
    tokenStore: {
      verify(header) { return auth.get(header?.slice('Bearer '.length)) ?? null; },
      hasScope(session, scope) { return session.scopes.includes(scope); },
    },
    logger: { error() {} },
  });
  t.after(async () => {
    try {
      if (transfers) operations.beginShutdown();
      await provisioner.stop();
      if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  await transfers?.initialize();
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  const route = id => `/instances/${id}/java-binding/provision`;
  async function request(endpoint, { method = 'GET', body, auth = 'admin' } = {}) {
    const res = await fetch(`${base}${endpoint}`, {
      method, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, value: await res.json() };
  }
  async function start(id = a.id) {
    const { value } = await request(route(id));
    return request(route(id), { method: 'POST', body: { confirm: true, revision: value.revision } });
  }
  async function settled(operation) {
    await operations.whenSettled(operation.id);
    return (await request(`/operations/${operation.id}`)).value.operation;
  }
  return { a, b, request, start, settled, route, root, db, dbFile, bus, runtimes,
    locks, javaService, bindings, operations };
}

async function buildArchive(root, padding = 0) {
  const cPath = path.join(root, 'fixture.c');
  const executable = path.join(root, 'fixture-java');
  fs.writeFileSync(cPath, `#include <stdio.h>
int main(void) {
  puts("    java.version = 25.0.99");
  puts("    java.runtime.version = ${VERSION}");
  puts("    java.vendor = Eclipse Adoptium");
  puts("    os.arch = ${architecture}");
  return 0;
}`);
  execFileSync('/usr/bin/cc', ['-arch', architecture, cPath, '-o', executable]);
  const archive = tar.pack();
  archive.entry({ name: 'jdk/bin/java', mode: 0o755 }, fs.readFileSync(executable));
  if (padding) archive.entry({ name: 'jdk/lib/fixture', mode: 0o644 }, randomBytes(padding));
  archive.finalize();
  const chunks = [];
  for await (const chunk of archive) chunks.push(chunk);
  return gzipSync(Buffer.concat(chunks));
}

function makeTransport({ archive = Buffer.from('not used'), alterMetadata, alterChecksum, expectedBytes, onBinary } = {}) {
  const hash = createHash('sha256').update(archive).digest('hex');
  const archiveSize = expectedBytes ?? archive.length;
  const official = {
    release_name: RELEASE, vendor: 'eclipse', version: { major: 25, openjdk_version: VERSION },
    binary: { architecture: architecture === 'arm64' ? 'aarch64' : 'x64', os: 'mac', image_type: 'jdk',
      project: 'jdk', jvm_impl: 'hotspot', heap_size: 'normal',
      package: { name: FILE, link: ASSET_URL, checksum_link: SHASUM, checksum: hash, size: archiveSize } },
  };
  const accesses = [];
  return {
    accesses,
    resolver: async () => [{ address: '8.8.8.8', family: 4 }],
    async requestImpl(url, { signal }) {
      accesses.push(url);
      let data;
      if (url.startsWith('https://api.adoptium.net/')) data = JSON.stringify(alterMetadata ? alterMetadata(official) : [official]);
      else if (url === SHASUM) data = alterChecksum ?? `${hash}  ${FILE}\n`;
      else if (url === ASSET_URL) data = onBinary ? await onBinary(signal, archive) : archive;
      else throw new Error('unexpected fixture source URL');
      return { status: 200, headers: {}, stream: Readable.from([Buffer.from(data)]) };
    },
  };
}

test('Java plan uses host and verified loader versions and enforces ACL before outbound access', async t => {
  const transport = makeTransport();
  const f = await setup(t, transport, { platform: 'darwin', architecture: 'arm64' });
  assert.equal((await f.request(f.route(f.a.id), { auth: 'limited' })).status, 403);
  const { status, value } = await f.request(f.route(f.a.id), { auth: 'reader' });
  assert.equal(status, 200);
  assert.deepEqual([value.requiredMajor, value.architecture, value.loaderVersion, value.canProvision], [25, 'arm64', '66.1.8', false]);
  assert.deepEqual([(await f.request(f.route(f.b.id))).value.requiredMajor, transport.accesses.length], [21, 0]);
  const start = { method: 'POST', body: { confirm: true, revision: value.revision } };
  assert.equal((await f.request(f.route(f.a.id), { ...start, auth: 'reader' })).status, 403);
  assert.equal((await f.request(f.route(f.a.id), { ...start, auth: 'limited' })).status, 403);
  assert.equal((await f.request(f.route(f.a.id), { ...start, body: { ...start.body, archivePath: '/tmp/jdk' } })).status, 400);
  f.db.prepare("UPDATE instance SET loader_version='0.1' WHERE id=?").run(f.a.id);
  const unsupported = await f.request(f.route(f.a.id));
  assert.equal(unsupported.value.reason, 'unknown_requirement');
  assert.equal(transport.accesses.length, 0);
});

test('unmapped game versions resolve the requirement through the official Mojang manifest', { skip: platform !== 'darwin' }, async t => {
  const gameVersion = '27.1';
  const manifest = 'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json';
  const entry = 'https://piston-meta.mojang.com/fixture/game-version.json';
  const transport = makeTransport({ alterMetadata: () => [] });
  const original = transport.requestImpl;
  transport.requestImpl = async (url, options) => {
    const json = url === manifest ? { versions: [{ id: gameVersion, url: entry }] }
      : url === entry ? { id: gameVersion, javaVersion: { majorVersion: 25 } } : null;
    if (!json) return original(url, options);
    transport.accesses.push(url);
    return { status: 200, headers: {}, stream: Readable.from([Buffer.from(JSON.stringify(json))]) };
  };
  const f = await setup(t, transport);
  f.db.prepare('UPDATE instance SET mc_version=? WHERE id=?').run(gameVersion, f.b.id);
  const { value: plan } = await f.request(f.route(f.b.id));
  assert.equal(plan.available, true);
  assert.equal(plan.requiredMajor, null);
  assert.deepEqual(transport.accesses, []);
  const started = await f.start(f.b.id);
  assert.equal(started.status, 202);
  assert.equal((await f.settled(started.value.operation)).error.code, 'JAVA_ADOPTIUM_UNAVAILABLE');
  assert.deepEqual(transport.accesses.slice(0, 2), [manifest, entry]);
  assert.match(transport.accesses[2], /\/assets\/latest\/25\/hotspot\?/);
});

test('metadata and sidecar validation fail closed before downloading or binding', { skip: platform !== 'darwin' }, async t => {
  for (const [policy, code] of [
    [{ alterMetadata: () => [] }, 'JAVA_ADOPTIUM_UNAVAILABLE'],
    [{ alterMetadata: entry => [{ ...entry, binary: { ...entry.binary, package: { ...entry.binary.package, link: 'https://github.com/other/file' } } }] }, 'JAVA_ADOPTIUM_METADATA_INVALID'],
    [{ alterChecksum: '0'.repeat(64) }, 'JAVA_ADOPTIUM_CHECKSUM_MISMATCH'],
    [{ expectedBytes: 1 }, 'JAVA_ADOPTIUM_CHECKSUM_MISMATCH'],
  ]) {
    await t.test(code, async subtest => {
      const transport = makeTransport(policy);
      const f = await setup(subtest, transport);
      const start = await f.start();
      assert.equal(start.status, 202);
      const done = await f.settled(start.value.operation);
      assert.equal(done.state, 'failed');
      assert.equal(done.error.code, code);
      assert.equal(f.bindings.activeForInstance(f.a.id), null);
      assert.deepEqual(f.runtimes.list(), []);
      if (policy.expectedBytes === undefined) assert.equal(transport.accesses.includes(ASSET_URL), false);
    });
  }
});

test('Java catalog feedback keeps release, checksum and optional Mojang lookup failures separate', async t => {
  const transport = makeTransport();
  const original = transport.requestImpl;
  const requests = [];
  let step = 'releases';
  transport.requestImpl = async (url, options) => {
    requests.push(url);
    if (step === 'checksum' && url !== SHASUM) return original(url, options);
    if (step === 'releases') throw new Error('private-ticket /private/path');
    return { status: 503, headers: { 'retry-after': '42' }, stream: Readable.from(['private-ticket']) };
  };
  const f = await setup(t, transport, { platform: 'darwin', architecture });
  const review = () => f.request('/runtimes/library/plan', { method: 'POST', body: { major: 25, architecture } });
  const first = await review();
  assert.equal(first.status, 502);
  assert.equal(first.value.error.code, 'JAVA_DOWNLOAD_NETWORK');
  assert.deepEqual(first.value.error.details, { source: 'adoptium', step, reason: 'network' });
  assert.doesNotMatch(first.value.error.message, /HTTP|502|private-ticket|\/private\//);
  step = 'checksum';
  const second = await review();
  assert.equal(second.status, 502);
  assert.equal(second.value.error.code, 'JAVA_DOWNLOAD_NETWORK');
  assert.deepEqual(second.value.error.details, { source: 'adoptium', step, reason: 'http', upstreamStatus: 503, retryAfterMs: 42000 });
  assert.match(second.value.error.message, /Adoptium.*校验文件.*503.*42 秒/);
  assert.doesNotMatch(JSON.stringify(second.value), /https:|private-ticket|github|temurin-fixture/);
  const task = await f.settled((await f.start()).value.operation);
  assert.deepEqual(task.error, { code: 'JAVA_DOWNLOAD_NETWORK', message: second.value.error.message });
  assert.equal(requests.length, 5);
  assert.ok(!requests.includes(ASSET_URL));
  step = 'versions';
  f.db.prepare('UPDATE instance SET mc_version=? WHERE id=?').run('27.1', f.b.id);
  const game = await f.settled((await f.start(f.b.id)).value.operation);
  assert.equal(game.error.code, 'JAVA_DOWNLOAD_NETWORK');
  assert.match(game.error.message, /Mojang.*版本目录.*503/);
  assert.equal(requests.length, 6);
  assert.deepEqual(f.runtimes.list(), []);
});

test('cancellation and stale binding revision preserve the old instance and clean downloaded staging', { skip: platform !== 'darwin' }, async t => {
  let downloading;
  const entered = new Promise(resolve => { downloading = resolve; });
  const transport = makeTransport({ onBinary: async signal => {
    downloading();
    await new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } });
  const f = await setup(t, transport);
  const { value: first } = await f.request(f.route(f.a.id));
  const dispatched = await f.start();
  assert.equal(dispatched.status, 202);
  await entered;
  const op = dispatched.value.operation;
  assert.equal((await f.start()).status, 409);
  assert.equal((await f.request(`/operations/${op.id}/cancel`, { method: 'POST', auth: 'operator' })).status, 403);
  const cancelled = await f.request(`/operations/${op.id}/cancel`, { method: 'POST' });
  assert.equal(cancelled.status, 200);
  assert.equal((await f.settled(op)).state, 'cancelled');
  assert.equal(f.bindings.activeForInstance(f.a.id), null);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'runtimes', 'downloads', '.adoptium')), []);
  f.db.prepare("UPDATE instance SET core='neoforge', loader_version='26.3.0.109' WHERE id=?").run(f.a.id);
  const stale = await f.request(f.route(f.a.id), { method: 'POST', body: { confirm: true, revision: first.revision } });
  assert.equal(stale.status, 412);
});

test('an instance version change during an accepted download blocks the installation commit', { skip: platform !== 'darwin' }, async t => {
  let downloading;
  let finishDownload;
  const entered = new Promise(resolve => { downloading = resolve; });
  const finish = new Promise(resolve => { finishDownload = resolve; });
  const f = await setup(t, makeTransport({ onBinary: async (_signal, file) => {
    downloading();
    await finish;
    return file;
  } }));
  const start = await f.start();
  assert.equal(start.status, 202);
  await entered;
  try {
    f.db.prepare("UPDATE instance SET core='neoforge', loader_version='26.3.0.109' WHERE id=?").run(f.a.id);
  } finally {
    finishDownload();
  }
  const done = await f.settled(start.value.operation);
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'JAVA_PROVISION_TARGET_CHANGED');
  assert.equal(f.bindings.activeForInstance(f.a.id), null);
  assert.deepEqual(f.runtimes.list(), []);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'runtimes', 'downloads', '.adoptium')), []);
});

test('automatic downloads refuse a redirected runtime directory', { skip: platform !== 'darwin' }, async t => {
  const transport = makeTransport();
  const f = await setup(t, transport);
  const redirected = path.join(f.root, 'unrelated');
  fs.mkdirSync(redirected);
  const runtimes = path.join(f.root, 'runtimes');
  fs.mkdirSync(runtimes);
  fs.symlinkSync(redirected, path.join(runtimes, 'downloads'));
  const started = await f.start();
  const done = await f.settled(started.value.operation);
  assert.equal(done.error.code, 'PATH_ESCAPE');
  assert.equal(transport.accesses.includes(ASSET_URL), false);
  assert.deepEqual(fs.readdirSync(redirected), []);
});

test('installer rollback includes binding rows and retry reuses one verified runtime across two isolated instances', { skip: platform !== 'darwin' }, async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-adoptium-archive-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const transport = makeTransport({ archive: await buildArchive(work) });
  const f = await setup(t, transport);
  f.db.prepare("UPDATE instance SET core='neoforge', mc_version='26.3', loader_version='26.3.0.109' WHERE id=?").run(f.b.id);
  f.db.exec(`CREATE TRIGGER fail_bind BEFORE INSERT ON audit_log WHEN NEW.action='instance.javaBinding.set'
    BEGIN SELECT RAISE(ABORT, 'fixture binding audit failed'); END`);
  const failed = await f.start();
  assert.equal((await f.settled(failed.value.operation)).state, 'failed');
  assert.equal(f.bindings.activeForInstance(f.a.id), null);
  assert.equal(f.bindings.activeForInstance(f.b.id), null);
  assert.deepEqual(f.runtimes.list(), []);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'runtimes', '.staging')), []);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'runtimes', 'downloads', '.adoptium')), []);
  f.db.exec('DROP TRIGGER fail_bind');

  const provisioned = await f.start();
  const done = await f.settled(provisioned.value.operation);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(done.result.bindingId, f.bindings.activeForInstance(f.a.id).id);
  assert.equal(f.bindings.activeForInstance(f.b.id), null);
  assert.equal(done.result.runtimeId, f.runtimes.list()[0].id);
  assert.equal(f.runtimes.list()[0].sourceKind, 'adoptium_api');
  const cold = new OperationService({ db: f.db });
  assert.deepEqual(cold.get(done.id).result, done.result);
  assert.ok(f.bus.since(0).filter(e => e.topic === 'operation.progress' && e.data.operationId === done.id)
    .every(e => e.instanceId === f.a.id));

  const firstBinding = f.bindings.activeForInstance(f.a.id);
  const reused = await f.start(f.b.id);
  const reusedResult = await f.settled(reused.value.operation);
  assert.equal(reusedResult.state, 'succeeded', JSON.stringify(reusedResult.error));
  assert.equal(reusedResult.result.runtimeId, done.result.runtimeId);
  const repeated = await f.start();
  assert.deepEqual((await f.settled(repeated.value.operation)).result, done.result);
  assert.deepEqual(f.bindings.activeForInstance(f.a.id), firstBinding);
  assert.equal(f.runtimes.list().length, 1);
  assert.equal(transport.accesses.filter(url => url === ASSET_URL).length, 2);
  assert.equal(f.locks.inspect(f.a.id), null);
  assert.equal(f.locks.inspect(f.b.id), null);
});

async function provisionWithMeter(f) {
  const peer = f.db.prepare('SELECT * FROM instance WHERE id=?').get(f.b.id);
  // Capture the asset size before extraction changes progress.total to a step
  // count. The speed meter is live only and can still be warming up at EOF.
  let asset;
  let metered = false;
  let speedSamples = 0;
  const unsubscribe = f.bus.subscribe(({ topic, instanceId, data }) => {
    if (topic !== 'operation.progress' || instanceId !== f.a.id ||
        data.kind !== JAVA_PROVISION_OPERATION || data.progress?.phase !== 'download') return;
    asset ??= { id: data.operationId, size: data.progress.total };
    const row = f.operations.transfers.list().find(item => item.id === asset.id);
    if (row?.state !== 'downloading' || !row.bytes) return;
    metered ||= row.meter === 'starting' || row.meter === 'active';
    if (row.meter === 'active' && row.speed > 0) speedSamples++;
  });
  let done;
  try {
    const started = await f.start();
    assert.equal(started.status, 202);
    done = await f.settled(started.value.operation);
  } finally {
    unsubscribe();
  }
  assert.equal(done.state, 'succeeded', done.error?.code);
  assert.ok(asset && asset.id === done.id && Number.isSafeInteger(asset.size) && asset.size > 0);
  assert.ok(metered, 'no live download meter for this Java installation');
  const { status, value } = await f.request('/transfers');
  assert.equal(status, 200);
  assert.equal(value.resumable, true);
  assert.equal(value.items.length, 1);
  const [row] = value.items;
  assert.ok(row.id === done.id && row.instanceId === f.a.id && row.kind === JAVA_PROVISION_OPERATION);
  assert.equal(row.state, 'succeeded');
  assert.equal(row.total, asset.size);
  assert.equal(row.bytes, row.total);
  // A fresh data directory has no reusable prefix. Retries can add traffic.
  assert.ok(Number.isSafeInteger(row.receivedBytes) && row.receivedBytes >= row.total);
  assert.ok(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs > 0);
  assert.ok(!transferFor(f.operations.runs.get(done.id).controller.signal));
  assert.equal(fs.readdirSync(f.operations.transfers.store.root).length, 0);

  const [runtime] = f.runtimes.list();
  assert.equal(runtime.major, 25);
  assert.equal(runtime.arch, architecture);
  assert.equal(runtime.binaryArch, architecture);
  assert.equal(runtime.vendor, 'Eclipse Adoptium');
  assert.equal(runtime.sourceKind, 'adoptium_api');
  assert.match(runtime.sha256, /^[a-f0-9]{64}$/);
  const binding = f.bindings.activeForInstance(f.a.id);
  assert.ok(done.result.instanceId === f.a.id && done.result.bindingId === binding.id);
  assert.ok(binding.runtimeId === runtime.id && done.result.runtimeId === runtime.id);
  assert.ok(isDeepStrictEqual(f.db.prepare('SELECT * FROM instance WHERE id=?').get(f.b.id), peer));
  assert.ok(f.bindings.activeForInstance(f.b.id) === null);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM instance_process').get().n, 0);
  assert.equal(fs.readdirSync(path.join(f.root, 'runtimes', 'downloads', '.adoptium')).length, 0);
  assert.equal(fs.readdirSync(path.join(f.root, 'runtimes', '.staging')).length, 0);
  return { done, runtime, row, speedSamples };
}

test('live Adoptium origin discovers, downloads, verifies and binds macOS Java for Forge without launching Minecraft', {
  skip: !LIVE || platform !== 'darwin', timeout: 90 * 60_000,
}, async t => {
  const f = await setup(t, undefined, { withTransfers: true });
  const { done, runtime, row, speedSamples } = await provisionWithMeter(f);
  t.diagnostic(JSON.stringify({ java: runtime.version, major: runtime.major, architecture, sha256: runtime.sha256,
    operation: done.state, reused: false, peerUnchanged: true, instanceProcesses: 0, stagingEmpty: true,
    totalBytes: row.total, receivedBytes: row.receivedBytes, elapsedMs: row.elapsedMs, speedSamples }));
});

test('global official Java review and install require unscoped admin and leave both bindings untouched', { skip: platform !== 'darwin' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-global-java-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archive = await buildArchive(root);
  const transport = makeTransport({ archive });
  const f = await setup(t, transport);
  const route = '/runtimes/library';
  const body = { major: 25, architecture };
  assert.equal((await f.request(route, { auth: 'limited' })).status, 403);
  assert.equal((await f.request(route + '/plan', { method: 'POST', body, auth: 'reader' })).status, 403);
  assert.equal(transport.accesses.length, 0);
  const reviewed = await f.request(route + '/plan', { method: 'POST', body });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.value));
  const expectedSha256 = createHash('sha256').update(archive).digest('hex');
  assert.equal(reviewed.value.plan.sha256, expectedSha256);
  const stale = await f.request(route, { method: 'POST', body: { ...body, confirm: true, expectedSha256: '0'.repeat(64) } });
  assert.equal((await f.settled(stale.value.operation)).error.code, 'JAVA_LIBRARY_PLAN_CHANGED');
  assert.equal(transport.accesses.includes(ASSET_URL), false);
  const started = await f.request(route, { method: 'POST', body: { ...body, confirm: true, expectedSha256 } });
  assert.equal(started.status, 202);
  assert.equal((await f.request('/operations/' + started.value.operation.id, { auth: 'limited' })).status, 403);
  const complete = await f.settled(started.value.operation);
  assert.equal(complete.state, 'succeeded', JSON.stringify(complete.error));
  assert.equal(complete.result.runtimeId, f.runtimes.list()[0].id);
  assert.equal(f.bindings.activeForInstance(f.a.id), null);
  assert.equal(f.bindings.activeForInstance(f.b.id), null);
  assert.equal(f.runtimes.list()[0].pinnedByUser, false);
});

test('cancelling a global Java download leaves the library and instances untouched', { skip: platform !== 'darwin' }, async t => {
  let downloading;
  const entered = new Promise(resolve => { downloading = resolve; });
  const f = await setup(t, makeTransport({ onBinary: async signal => {
    downloading();
    await new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } }));
  const route = '/runtimes/library';
  const body = { major: 25, architecture };
  const { value: { plan } } = await f.request(route + '/plan', { method: 'POST', body });
  const result = await f.request(route, { method: 'POST', body: { ...body, confirm: true, expectedSha256: plan.sha256 } });
  assert.equal(result.status, 202);
  const { operation } = result.value;
  await entered;
  assert.equal((await f.request(route)).value.operationId, operation.id);
  const cancel = '/operations/' + operation.id + '/cancel';
  assert.equal((await f.request(cancel, { method: 'POST', auth: 'limited' })).status, 403);
  assert.equal((await f.request(cancel, { method: 'POST' })).status, 200);
  assert.equal((await f.settled(operation)).state, 'cancelled');
  assert.equal((await f.request(route)).value.operationId, null);
  assert.deepEqual(f.runtimes.list(), []);
  assert.equal(f.bindings.activeForInstance(f.a.id), null);
  assert.equal(f.bindings.activeForInstance(f.b.id), null);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'runtimes', 'downloads', '.adoptium')), []);
});

// Exercise the ordinary API, job persistence and installer. Only the HTTPS
// transport and native test JDK payload are synthetic.
function archiveTransport(bytes, reply) {
  const transport = makeTransport({ archive: bytes });
  const metadata = transport.requestImpl;
  const ranges = [];
  transport.requestImpl = async (url, options) => {
    if (url !== ASSET_URL) return metadata(url, options);
    ranges.push(options.headers.range ?? null);
    return reply(ranges.length, options);
  };
  return { transport, ranges };
}

function responseBytes(bytes, status = 200, headers = {}) {
  return { status, headers: { 'content-length': String(bytes.length), ...headers }, stream: Readable.from([bytes]) };
}

function interrupted(bytes) {
  return { status: 200, headers: {}, stream: Readable.from((async function* () {
    yield bytes;
    await delay(35);
    throw Object.assign(new Error('synthetic signed URL must stay private'), { code: 'ECONNRESET' });
  })()) };
}

async function installTestArchive(f, bytes, global) {
  if (!global) return (await f.start()).value.operation;
  const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
  const result = await f.request('/runtimes/library', {
    method: 'POST', body: { major: 25, architecture, confirm: true, expectedSha256 },
  });
  assert.equal(result.status, 202);
  return result.value.operation;
}

function assertDownloadCleanup(f) {
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'runtimes', 'downloads', '.adoptium')), []);
  assert.equal(f.bindings.activeForInstance(f.b.id), null);
}

test('interrupted Java downloads resume verified bytes or safely restart when Range is refused', { skip: platform !== 'darwin' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = await buildArchive(root);
  const cut = Math.floor(bytes.length / 2);
  for (const behavior of ['resume', 'ignore', 'reject', 'invalid-range']) {
    await t.test(behavior, async sub => {
      const global = behavior === 'ignore' || behavior === 'reject';
      const { transport, ranges } = archiveTransport(bytes, attempt => {
        if (attempt === 1) return interrupted(bytes.subarray(0, cut));
        if (attempt === 3 || behavior === 'ignore') return responseBytes(bytes);
        if (behavior === 'reject') return responseBytes(Buffer.alloc(0), 416);
        const total = behavior === 'invalid-range' ? bytes.length + 1 : bytes.length;
        return responseBytes(bytes.subarray(cut), 206, { 'content-range': `bytes ${cut}-${bytes.length - 1}/${total}` });
      });
      const f = await setup(sub, transport);
      const result = await f.settled(await installTestArchive(f, bytes, global));
      assert.equal(result.state, 'succeeded', JSON.stringify(result.error));
      const fullRetry = ['reject', 'invalid-range'].includes(behavior);
      assert.deepEqual(ranges, [null, `bytes=${cut}-`, ...(fullRetry ? [null] : [])]);
      const [runtime] = f.runtimes.list();
      assert.equal(runtime.sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.equal(f.bindings.activeForInstance(f.a.id)?.runtimeId, global ? undefined : runtime.id);
      assertDownloadCleanup(f);
    });
  }
});

test('Java transfer failures have bounded retries, distinct sanitized errors and no installed files', { skip: platform !== 'darwin' }, async t => {
  const bytes = Buffer.from('expected bytes');
  const unsafe = 'https://example.invalid/release?ticket=fixture-private';
  for (const [kind, code, attempts] of [
    ['idle', 'JAVA_DOWNLOAD_TIMEOUT', 3],
    ['disconnect', 'JAVA_DOWNLOAD_NETWORK', 3],
    ['corrupt', 'JAVA_ADOPTIUM_CHECKSUM_MISMATCH', 2],
    ['space', 'JAVA_DISK_FULL', 1],
    ['denied', 'JAVA_DOWNLOAD_NETWORK', 1],
  ]) {
    await t.test(kind, async sub => {
      const { transport, ranges } = archiveTransport(bytes, attempt => {
        if (kind === 'idle') return { status: 200, headers: {}, stream: new PassThrough() };
        if (kind === 'denied') return responseBytes(Buffer.alloc(0), 403);
        if (kind === 'corrupt') {
          if (attempt === 1) return interrupted(bytes.subarray(0, 3));
          return responseBytes(Buffer.alloc(bytes.length - 3), 206,
            { 'content-range': `bytes 3-${bytes.length - 1}/${bytes.length}` });
        }
        throw Object.assign(new Error(unsafe), { code: kind === 'space' ? 'ENOSPC' : 'ECONNRESET' });
      });
      const f = await setup(sub, transport, { idleTimeoutMs: 100 });
      const result = await f.settled(await installTestArchive(f, bytes, kind === 'idle'));
      assert.equal(result.state, 'failed');
      assert.equal(result.error.code, code, JSON.stringify(result.error));
      assert.equal(ranges.length, attempts);
      assert.doesNotMatch(JSON.stringify(result), /ticket=|example\.invalid|fixture-private/);
      assert.deepEqual(f.runtimes.list(), []);
      assert.equal(f.bindings.activeForInstance(f.a.id), null);
      assertDownloadCleanup(f);
    });
  }
});

test('cancel closes a stalled Java body with partial bytes and never retries', { skip: platform !== 'darwin' }, async t => {
  const bytes = Buffer.from('cancel at partial');
  const stream = new PassThrough();
  const { promise, resolve } = Promise.withResolvers();
  const { transport, ranges } = archiveTransport(bytes, () => {
    stream.write(bytes.subarray(0, 5));
    resolve();
    return { status: 200, headers: {}, stream };
  });
  const f = await setup(t, transport);
  const op = await installTestArchive(f, bytes, false);
  await promise;
  await delay(35);
  assert.equal((await f.request('/operations/' + op.id + '/cancel', { method: 'POST' })).status, 200);
  const result = await f.settled(op);
  assert.equal(result.state, 'cancelled');
  assert.equal(result.error.code, 'CANCELLED');
  assert.equal(stream.destroyed, true);
  assert.deepEqual(ranges, [null]);
  assertDownloadCleanup(f);
});

const MiB = 1024 * 1024;

test('instance Java provisioning uses the download center for ranges and full-response fallback', {
  skip: platform !== 'darwin',
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-java-meter-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = await buildArchive(root, 8 * MiB);
  const cut = Math.floor(bytes.length / 2);
  const first = 'bytes=0-' + (cut - 1);
  const second = 'bytes=' + cut + '-' + (bytes.length - 1);
  for (const status of [206, 200]) {
    await t.test('archive responds with ' + status, async sub => {
      const { transport, ranges } = archiveTransport(bytes, n => {
        if (status === 200) {
          // Reuse the first response. Space writes past the meter's 500 ms
          // sampling interval so the test also observes a positive rate.
          return { status, headers: { 'content-length': String(bytes.length) }, stream: (async function* () {
            yield bytes.subarray(0, cut);
            await delay(550);
            yield bytes.subarray(cut);
          })() };
        }
        const [start, end] = n === 1 ? [0, cut] : [cut, bytes.length];
        return responseBytes(bytes.subarray(start, end), status, {
          'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + bytes.length, etag: '"fixture"',
        });
      });
      const f = await setup(sub, transport, { withTransfers: true });
      const { runtime, row, speedSamples } = await provisionWithMeter(f);
      assert.deepEqual(ranges, status === 206 ? [first, second] : [first]);
      assert.equal(row.fallback, status === 206 ? null : 'range');
      if (status === 200) assert.ok(speedSamples > 0);
      assert.equal(row.total, bytes.length);
      assert.equal(row.receivedBytes, bytes.length);
      assert.equal(runtime.sha256, createHash('sha256').update(bytes).digest('hex'));
    });
  }
});

test('Java retry ceiling and progress are measured against the highest useful prefix', () => {
  const advancing = new JavaDownloadBudget();
  for (let i = 1; i < 24; ++i) {
    assert.equal(advancing.attempt, i);
    assert.equal(advancing.nextDelay(i * MiB), 250);
  }
  assert.equal(advancing.attempt, 24);
  assert.equal(advancing.nextDelay(24 * MiB), null);
  const repeated = new JavaDownloadBudget();
  assert.equal(repeated.nextDelay(8 * MiB), 250);
  assert.equal(repeated.nextDelay(0), 250);
  assert.equal(repeated.nextDelay(7 * MiB), 500);
  assert.equal(repeated.nextDelay(8 * MiB + 1), null);
  const cumulative = new JavaDownloadBudget();
  for (const n of [0.5, 1, 1.5, 2, 2.5]) assert.notEqual(cumulative.nextDelay(n * MiB), null);
});

test('four advancing disconnections resume on the fifth request and install the complete verified JDK', {
  skip: platform !== 'darwin',
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-advancing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = await buildArchive(root, 4 * MiB);
  assert.ok(bytes.length > 4 * MiB);
  const { transport, ranges } = archiveTransport(bytes, attempt => {
    const start = (attempt - 1) * MiB;
    const headers = { 'content-length': String(bytes.length - start),
      'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}` };
    if (attempt === 5) return responseBytes(bytes.subarray(start), 206, headers);
    return { ...interrupted(bytes.subarray(start, start + MiB)), status: start ? 206 : 200,
      headers: start ? headers : { 'content-length': String(bytes.length) } };
  });
  const f = await setup(t, transport);
  const result = await f.settled(await installTestArchive(f, bytes, false));
  assert.equal(result.state, 'succeeded', JSON.stringify(result.error));
  assert.deepEqual(ranges, [null, ...[1, 2, 3, 4].map(n => `bytes=${n * MiB}-`)]);
  assert.equal(f.runtimes.list()[0].sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(f.bindings.activeForInstance(f.a.id).runtimeId, f.runtimes.list()[0].id);
  assertDownloadCleanup(f);
});

test('repeated full responses cut at the same offset consume the no-progress budget and clean up', {
  skip: platform !== 'darwin',
}, async t => {
  const bytes = Buffer.alloc(2 * MiB, 1);
  const { transport, ranges } = archiveTransport(bytes, () => interrupted(bytes.subarray(0, MiB)));
  const f = await setup(t, transport);
  const result = await f.settled(await installTestArchive(f, bytes, true));
  assert.equal(result.error.code, 'JAVA_DOWNLOAD_NETWORK');
  assert.deepEqual(ranges, [null, ...Array(3).fill(`bytes=${MiB}-`)]);
  assert.deepEqual(f.runtimes.list(), []);
  assertDownloadCleanup(f);
});
