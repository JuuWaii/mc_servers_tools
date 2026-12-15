import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { ALL_SCOPES, generateToken } from '../auth/token.js';
import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository } from '../db/repositories.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { InstanceService } from '../runtime/instance-service.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { artifactPath, removeCached } from '../sources/cache.mjs';
import { indexPath } from '../sources/core-library.mjs';
import { createDownloadManagement } from '../sources/download-management.mjs';
import { TransferCenter } from '../sources/transfer-center.mjs';

const game = '1.21.4';
const selection = source => ({ source, gameVersion: game, build: { mojang: game, paper: '232', folia: '6' }[source] });
const library = '/sources/core-library';
const endpoint = item => library + '/' + item.key + '/install-offline';
const confirm = (item, instanceId) => ({ instanceId, expectedSha256: item.sha256, verifiedAtMs: item.offlineVerifiedAtMs });
const content = Buffer.alloc(512 * 1024 + 17, 'synthetic bytes, never executed');
const hash = algorithm => createHash(algorithm).update(content).digest('hex');
const sha256 = hash('sha256'), sha1 = hash('sha1');
const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Real providers, library/cache writes, SQLite, locks, auth and operation
// queue. Only the upstream socket is redirected to an isolated HTTP fixture.
async function fixture(t) {
  const dataDir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'blockisle-core-'));
  const root = join(dataDir, 'cache', 'artifacts');
  const blob = artifactPath(root, sha256);
  const source = { requests: 0, files: 0, offline: false, blocked: 0 };
  const upstream = http.createServer((req, res) => {
    source.requests++;
    const host = req.headers.host;
    const json = value => res.end(JSON.stringify(value));
    if (host === 'launchermeta.mojang.com') return json({ versions: [{ id: source.game ?? game, url: 'https://piston-meta.mojang.com/version' }] });
    if (host === 'piston-meta.mojang.com') return json({ id: source.game ?? game, javaVersion: { majorVersion: 21 },
      downloads: { server: { sha1, size: content.length, url: 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar' } } });
    if (host === 'fill.papermc.io') {
      const project = req.url.includes('/folia') ? 'folia' : 'paper';
      if (!req.url.endsWith('/builds')) return json({ versions: { '1.21': [game] } });
      const { build } = selection(project);
      const name = project + '-' + game + '-' + build + '.jar';
      const url = 'https://fill-data.papermc.io/v1/objects/' + sha256 + '/' + name;
      return json([{ id: Number(build), channel: 'STABLE', downloads: { 'server:default': {
        name, url: source.override ?? url, size: content.length, checksums: { sha256 } } } }]);
    }
    assert.ok(['piston-data.mojang.com', 'fill-data.papermc.io'].includes(host));
    source.files++;
    res.end(content);
  });
  const port = await listen(upstream);
  const lookup = t.mock.method(dns, 'lookup', async () => {
    if (source.offline) { source.blocked++; throw Error('unexpected network lookup'); }
    return [{ address: '93.184.216.34', family: 4 }];
  });
  syncBuiltinESMExports();
  t.mock.method(https, 'request', (options, callback) => {
    if (source.offline) { source.blocked++; throw Error('unexpected network request'); }
    return http.request({ hostname: '127.0.0.1', port, path: options.path, headers: options.headers }, callback);
  });
  const admin = generateToken(), limited = generateToken(), reader = generateToken(), operator = generateToken();
  const origin = 'https://paired.example';
  let current, number = 0;
  async function close() {
    if (!current) return;
    const { services, db, server } = current;
    current = null;
    await Promise.all(services.operations.beginShutdown().map(op => op.done));
    await new Promise(resolve => server.close(resolve));
    assert.equal(db.prepare('SELECT count(*) AS n FROM instance_operation_lock').get().n, 0);
    db.close();
  }
  t.after(async () => {
    await close();
    await new Promise(resolve => upstream.close(resolve));
    lookup.mock.restore();
    syncBuiltinESMExports();
    await removeCached(root, sha256);
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.equal(source.blocked, 0);
  });
  async function open() {
    await close();
    const db = openDatabase(join(dataDir, 'test.sqlite'), migrations);
    const tokenStore = new SessionStore({ db, staticToken: [{ token: admin }, { token: limited, instanceIds: [] },
      { token: reader, scopes: ['read', 'admin'] }, { token: operator, scopes: ['operate', 'admin'] }] });
    const bus = new EventBus();
    const audit = new AuditRepository(db);
    const instances = new InstanceRepository(db);
    const instanceLocks = new InstanceLocks({ db });
    const instanceService = new InstanceService({ instances, audit, dataDir, bus });
    const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks });
    const transfers = new TransferCenter(dataDir);
    await transfers.initialize();
    const operations = new OperationService({ db, bus, audit, transfers });
    operations.reconcileInterruptedLibraryDownloads();
    const services = { instances, instanceService, coreReceipts, instanceLocks, operations, audit };
    services.downloadManagement = createDownloadManagement({ db, dataDir, ...services });
    const { server } = createApp({ config: { dataDir, remoteEnabled: true, remoteOrigins: [origin],
      limits: { authFailuresPerMinute: 100, maxBodyBytes: 4096 } }, services, tokenStore, bus });
    const local = await listen(server);
    async function request(path = library, body, status = 200, token = admin, headers = {}, method) {
      const res = await fetch('http://127.0.0.1:' + local + '/api/v1' + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      const json = await res.json();
      assert.equal(res.status, status, path + ' ' + JSON.stringify(json));
      if (path !== library + '/plan') assert.doesNotMatch(JSON.stringify(json), /https?:|\/Users|\.sqlite|blockisle-core-|\/artifacts\//);
      return json;
    }
    async function finish({ operation }, state = 'succeeded') {
      await operations.whenSettled(operation.id);
      const { operation: result } = await request('/operations/' + operation.id);
      assert.equal(result.state, state, JSON.stringify(result));
      return result;
    }
    async function download(project = 'mojang', state) {
      const input = selection(project);
      const { plan } = await request(library + '/plan', input);
      await finish(await request(library, { ...input, expectedKey: plan.key, confirm: true }, 202), state);
      return (await request()).items.find(row => row.key === plan.key);
    }
    function create(core = 'vanilla', options = {}) {
      const view = instanceService.create({ name: 'Test ' + ++number, mcVersion: game, core, port: 32000 + number, ...options },
        { initializeProperties: true });
      return instances.get(view.id);
    }
    current = { request, create, download, finish, services, db, tokenStore, root, blob, source, server, open,
      limited, reader, operator, origin, admin };
    return current;
  }
  return open();
}

for (const project of ['mojang', 'paper', 'folia']) {
  test('verified ' + project + ' survives restart and installs an independent managed pair entirely offline', async t => {
    const first = await fixture(t);
    const item = await first.download(project);
    assert.ok(item.offlineVerifiedAtMs > 0);
    assert.equal(first.source.files, 1);
    first.source.offline = true;
    const { request, create, services, finish, blob } = await first.open();
    const listing = await request();
    assert.equal(listing.canInstallOffline, true);
    assert.deepEqual(listing.items, [item]);
    const instance = create(project === 'mojang' ? 'vanilla' : project);
    const path = name => join(instance.rootDir, name);
    const properties = fs.readFileSync(path('server.properties'));
    const result = await finish(await request(endpoint(item), confirm(item, instance.id), 202));
    assert.equal(result.kind, 'core.install');
    assert.equal(result.instanceId, instance.id);
    const receipt = services.coreReceipts.getActive(instance.id);
    assert.equal(receipt.provider, project);
    assert.equal(receipt.installOperationId, result.id);
    assert.equal(receipt.artifactSha256, sha256);
    assert.equal(receipt.artifactSha1, project === 'mojang' ? sha1 : null);
    assert.equal(receipt.artifactSize, content.length);
    const meta = JSON.parse(fs.readFileSync(path('.mc-core.json')));
    assert.equal(meta.artifact.url, receipt.artifactSourceUrl);
    assert.equal(meta.artifact.cacheHit, true);
    assert.equal(meta.regionThreading, project === 'folia');
    if (project === 'mojang') assert.equal(meta.javaMajor, 21);
    assert.deepEqual(fs.readFileSync(path('server/server.jar')), content);
    assert.notEqual(fs.statSync(blob).ino, fs.statSync(path('server/server.jar')).ino);
    assert.deepEqual(fs.readFileSync(path('server.properties')), properties);
    assert.equal(fs.readFileSync(path('eula.txt'), 'utf8'), 'eula=false\n');
    assert.deepEqual(fs.readdirSync(path('tmp')), []);
    assert.deepEqual(services.instances.get(instance.id), instance);
    const gate = await request('/instances/' + instance.id + '/startup-eligibility');
    assert.equal(gate.receipt.id, receipt.id);
    assert.equal(gate.eligibility, 'blocked');
    for (const code of ['JAVA_BINDING_READY', 'EULA_CONSENT_PRESENT']) {
      assert.equal(gate.checks.find(check => check.code === code).ok, false);
    }
    await request(endpoint(item), confirm(item, instance.id), 409);
    assert.equal(first.source.files, 1);
  });
}

test('0037 upgrade grants nothing retroactively. An official cache hit recertifies without a second body', async t => {
  const first = await fixture(t);
  const old = await first.download();
  first.db.exec('DROP TABLE core_library_receipt; DELETE FROM schema_migrations WHERE version=38');
  const f = await first.open();
  assert.equal(f.db.prepare('SELECT max(version) AS n FROM schema_migrations').get().n, 38);
  const instance = f.create();
  const verify = await f.request(library + '/' + old.key + '/verify', {});
  assert.equal(verify.verified, true);
  assert.equal((await f.request()).items[0].offlineVerifiedAtMs, undefined);
  await f.request(endpoint(old), confirm(old, instance.id), 409);
  const before = f.source.requests;
  const item = await f.download();
  assert.ok(f.source.requests > before);
  assert.equal(f.source.files, 1);
  assert.ok(item.offlineVerifiedAtMs > 0);
  const refreshed = await f.download();
  assert.ok(refreshed.offlineVerifiedAtMs > item.offlineVerifiedAtMs);
  f.source.offline = true;
  await f.request(endpoint(item), confirm(item, instance.id), 412);
  await f.finish(await f.request(endpoint(refreshed), confirm(refreshed, instance.id), 202));
});

test('an unreadable index never exposes the cache directory in a response', async t => {
  const f = await fixture(t);
  const item = await f.download();
  const dir = join(f.root, '..', 'core-library');
  fs.renameSync(dir, dir + '.old');
  fs.writeFileSync(dir, 'not a directory');
  const response = await f.request(library, undefined, 503);
  assert.equal(response.error.code, 'CORE_LIBRARY_UNAVAILABLE');
  await f.request(endpoint(item), confirm(item, f.create().id), 409);
});

test('one identical Mojang artifact under a new version never reuses the previous version approval', async t => {
  const f = await fixture(t);
  const first = await f.download();
  const old = f.create();
  const version = '1.21.5';
  f.source.game = version;
  const input = { source: 'mojang', build: version, gameVersion: version };
  await f.finish(await f.request(library, { ...input, expectedKey: first.key, confirm: true }, 202));
  f.source.offline = true;
  const { items } = await f.request();
  assert.equal(items.length, 1);
  assert.equal(items[0].key, first.key);
  assert.equal(items[0].gameVersion, version);
  assert.equal(f.source.files, 1);
  await f.request(endpoint(first), confirm(first, old.id), 412);
  await f.request(endpoint(first), confirm(items[0], old.id), 409);
  const match = f.create('vanilla', { mcVersion: version });
  await f.finish(await f.request(endpoint(first), confirm(items[0], match.id), 202));
  assert.equal(f.services.coreReceipts.getActive(match.id).gameVersion, version);
});

test('only a direct global static administrator sees the capability or can install', async t => {
  const f = await fixture(t);
  const item = await f.download();
  f.source.offline = true;
  const id = f.create().id;
  const { code } = f.tokenStore.createPairingCode({ scopes: ALL_SCOPES });
  const { token } = f.tokenStore.redeem({ code, clientName: 'static-local' });
  for (const [bearer, headers] of [[token], [f.reader], [f.operator], [f.admin, { origin: f.origin }],
    [f.admin, { 'x-forwarded-for': '127.0.0.1' }], [f.admin, { 'sec-fetch-site': 'cross-site' }]]) {
    const listing = await f.request(library, undefined, 200, bearer, headers);
    assert.equal(listing.canInstallOffline, undefined);
    assert.equal(listing.items[0].offlineVerifiedAtMs, undefined);
    await f.request(endpoint(item), confirm(item, id), 403, bearer, headers);
  }
  await f.request(library, undefined, 403, f.limited);
  await f.request(endpoint(item), confirm(item, id), 403, f.limited);
  const valid = confirm(item, id);
  for (const body of [[], null, {}, { ...valid, verifiedAtMs: 0 }, { ...valid, instanceId: '../server' },
    { ...valid, expectedSha256: [sha256] }, { ...valid, path: 'private' }, { ...valid, source: 'paper' },
    { ...valid, url: 'https://untrusted.example' }]) {
    await f.request(endpoint(item), body, 400);
  }
  await f.request(endpoint(item) + '?a=b', valid, 400);
  await f.request(endpoint(item), '{"instanceId":"ignored",' + JSON.stringify(valid).slice(1), 400);
  await f.request(endpoint(item), valid, 400, f.admin, { 'content-type': 'text/plain' });
  await f.request(endpoint(item), { ...valid, data: 'x'.repeat(513) }, 413);
  await f.request(endpoint({ key: 'invalid' }), valid, 400);
  await f.request(endpoint({ key: '0'.repeat(64) }), valid, 409);
  await f.request(endpoint(item), { ...valid, expectedSha256: '0'.repeat(64) }, 412);
  await f.request(endpoint(item), { ...valid, instanceId: randomUUID() }, 404);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM operation WHERE kind='core.install'").get().n, 0);
});

test('fresh target required even if files were removed after an earlier install', async t => {
  const f = await fixture(t);
  const item = await f.download('paper');
  f.source.offline = true;
  const reject = id => f.request(endpoint(item), confirm(item, id), 409);
  await reject(f.create().id);
  await reject(f.create('paper', { mcVersion: '1.21.1' }).id);
  await reject(f.create('paper', { coreVersion: '233' }).id);
  await reject(f.create('paper', { loader: 'forge' }).id);
  const { id, rootDir } = f.create('paper');
  f.services.instances.setState(id, 'running', null, Date.now());
  await reject(id);
  f.services.instances.setState(id, 'stopped', null, Date.now());
  const lock = await f.services.instanceLocks.acquire(id, { purpose: 'start' });
  try { await reject(id); } finally { await lock.release(); }
  for (const name of ['server/server.jar', '.mc-core.json', 'world/level.dat', 'mods/private.jar', 'unmanaged']) {
    const path = join(rootDir, name);
    fs.writeFileSync(path, 'preserve');
    await reject(id);
    assert.equal(fs.readFileSync(path, 'utf8'), 'preserve');
    fs.unlinkSync(path);
  }
  const server = join(rootDir, 'server');
  fs.rmdirSync(server);
  fs.symlinkSync(join(rootDir, 'world'), server);
  await reject(id);
  fs.unlinkSync(server);
  fs.mkdirSync(server);
  await f.finish(await f.request(endpoint(item), confirm(item, id), 202));
  f.db.prepare("UPDATE instance_core_receipt SET status='revoked' WHERE instance_id=?").run(id);
  fs.unlinkSync(join(server, 'server.jar'));
  fs.unlinkSync(join(rootDir, '.mc-core.json'));
  await reject(id);
});

test('old index, identical replacement, symlink, invalid origin and unsuccessful library write cannot confer trust', async t => {
  const f = await fixture(t);
  const id = f.create().id;
  let item = await f.download();
  const index = indexPath(f.root, item.key);
  const stale = async () => {
    const listing = await f.request();
    assert.equal(listing.items.find(entry => entry.key === item.key)?.offlineVerifiedAtMs, undefined);
    await f.request(endpoint(item), confirm(item, id), 409);
  };
  const original = fs.readFileSync(index);
  fs.writeFileSync(index, JSON.stringify({ ...JSON.parse(original), gameVersion: '1.20.4', build: '1.20.4' }));
  await stale();
  fs.writeFileSync(index, original);
  await stale();
  item = await f.download();
  const dir = join(f.root, sha256);
  fs.chmodSync(dir, 0o700);
  fs.renameSync(f.blob, f.blob + '.old');
  fs.symlinkSync(f.blob + '.old', f.blob);
  await stale();
  fs.unlinkSync(f.blob);
  fs.writeFileSync(f.blob, content, { mode: 0o444 });
  await stale();
  fs.unlinkSync(f.blob + '.old');
  item = await f.download();
  fs.linkSync(f.blob, f.blob + '.link');
  await stale();
  fs.unlinkSync(f.blob + '.link');
  item = await f.download();
  f.db.exec("UPDATE core_library_receipt SET artifact_url='https://piston-data.mojang.com/private?secret=1'");
  await stale();
  item = await f.download();
  const audit = t.mock.method(f.services.audit, 'append', () => { throw Error('private details'); });
  await f.download('mojang', 'failed');
  audit.mock.restore();
  await stale();
  f.source.override = 'https://fill-data.papermc.io/v1/objects/' + sha256 + '/paper-1.21.4-232.jar?private';
  assert.equal((await f.download('paper')).offlineVerifiedAtMs, undefined);
  assert.equal(f.services.coreReceipts.getActive(id), null);
});

test('cache retirement invalidates every proof for the same blob, never the installed copy', async t => {
  const f = await fixture(t);
  const vanilla = await f.download(), paper = await f.download('paper');
  const { rootDir, id } = f.create();
  await f.finish(await f.request(endpoint(vanilla), confirm(vanilla, id), 202));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM core_library_receipt').get().n, 2);
  const resource = '/download-resources?kind=core-cache&id=' + paper.key;
  const { cacheRemoval } = await f.request(resource);
  const removed = await f.request(resource, { confirm: true, expectedRevision: cacheRemoval.revision },
    200, f.admin, {}, 'DELETE');
  assert.equal(removed.removed, true);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM core_library_receipt').get().n, 0);
  assert.equal(fs.existsSync(f.blob), false);
  assert.deepEqual(fs.readFileSync(join(rootDir, 'server/server.jar')), content);
  await f.download('paper');
  const listing = await f.request();
  assert.equal(listing.items.find(row => row.key === vanilla.key).offlineVerifiedAtMs, undefined);
  await f.request(endpoint(vanilla), confirm(vanilla, f.create().id), 409);
});

test('overlapping submissions reserve one target, cancellation during staging never commits', async t => {
  const f = await fixture(t);
  const item = await f.download();
  f.source.offline = true;
  const { id, rootDir } = f.create();
  const { instanceLocks, operations, coreReceipts } = f.services;
  const real = instanceLocks.withLock.bind(instanceLocks);
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  const held = t.mock.method(instanceLocks, 'withLock', (target, opts, fn) => real(target, opts, async lock => {
    entered.resolve();
    await release.promise;
    return fn(lock);
  }));
  const accepted = await f.request(endpoint(item), confirm(item, id), 202);
  try {
    await entered.promise;
    const duplicate = await f.request(endpoint(item), confirm(item, id), 409);
    assert.equal(duplicate.error.code, 'INSTANCE_BUSY');
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM operation WHERE kind='core.install'").get().n, 1);
  } finally { held.mock.restore(); release.resolve(); }
  await f.finish(accepted);
  const other = f.create();
  const begin = operations.beginCommit.bind(operations);
  t.mock.method(operations, 'beginCommit', op => {
    assert.equal(fs.readdirSync(join(other.rootDir, 'tmp')).length, 2);
    operations.cancel(op.id);
    return begin(op);
  });
  await f.finish(await f.request(endpoint(item), confirm(item, other.id), 202), 'cancelled');
  assert.deepEqual(fs.readdirSync(join(other.rootDir, 'tmp')), []);
  assert.deepEqual(fs.readdirSync(join(other.rootDir, 'server')), []);
  assert.equal(coreReceipts.getActive(other.id), null);
  assert.deepEqual(fs.readFileSync(join(rootDir, 'server/server.jar')), content);
});

for (const what of ['revocation', 'instance', 'other-file', 'cache', 'staged', 'late-conflict', 'receipt']) {
  test('no publication or unrelated cleanup after a late change: ' + what, async t => {
    const f = await fixture(t);
    const item = await f.download();
    f.source.offline = true;
    const { id, rootDir } = f.create();
    const { operations, coreReceipts } = f.services;
    const jar = join(rootDir, 'server', 'server.jar'), meta = join(rootDir, '.mc-core.json');
    const begin = operations.beginCommit.bind(operations);
    let hit = false;
    t.mock.method(operations, 'beginCommit', op => {
      const result = begin(op);
      hit = true;
      if (what === 'revocation') f.tokenStore.staticStore = null;
      if (what === 'instance') f.db.prepare("UPDATE instance SET mc_version='1.20.4' WHERE id=?").run(id);
      if (what === 'other-file') fs.writeFileSync(jar, 'user');
      if (what === 'cache') {
        fs.chmodSync(f.blob, 0o600);
        fs.writeFileSync(f.blob, Buffer.alloc(content.length));
        fs.chmodSync(f.blob, 0o444);
      }
      if (what === 'staged') {
        const dir = join(rootDir, 'tmp');
        const staged = fs.readdirSync(dir).map(n => join(dir, n)).find(p => fs.statSync(p).size === content.length);
        fs.chmodSync(staged, 0o600);
        fs.writeFileSync(staged, 'corrupt');
      }
      return result;
    });
    const original = f.tokenStore.staticStore;
    if (what === 'late-conflict') {
      const link = fs.linkSync;
      t.mock.method(fs, 'linkSync', (file, dest) => {
        if (dest === meta) fs.writeFileSync(meta, 'user', { flag: 'wx' });
        link(file, dest);
      });
    }
    if (what === 'receipt') t.mock.method(coreReceipts, 'commitCoreInstall', () => {
      assert.deepEqual(fs.readFileSync(jar), content);
      throw Error('internal-only ' + rootDir);
    });
    const accepted = await f.request(endpoint(item), confirm(item, id), 202);
    await operations.whenSettled(accepted.operation.id);
    f.tokenStore.staticStore = original;
    const done = await f.finish(accepted, 'failed');
    assert.equal(hit, true);
    if (what === 'revocation') assert.equal(done.error.code, 'FORBIDDEN');
    if (what === 'other-file') assert.equal(fs.readFileSync(jar, 'utf8'), 'user');
    else assert.equal(fs.existsSync(jar), false);
    if (what === 'late-conflict') assert.equal(fs.readFileSync(meta, 'utf8'), 'user');
    else assert.equal(fs.existsSync(meta), false);
    assert.equal(coreReceipts.getActive(id), null);
    assert.deepEqual(fs.readdirSync(join(rootDir, 'tmp')), []);
  });
}

test('a correct size and a matching stat snapshot cannot stand in for actual content verification', async t => {
  const f = await fixture(t);
  const item = await f.download();
  f.source.offline = true;
  fs.chmodSync(f.blob, 0o600);
  fs.writeFileSync(f.blob, Buffer.alloc(content.length));
  fs.chmodSync(f.blob, 0o444);
  // Model silent data corruption, which can leave all filesystem metadata unchanged.
  const st = fs.lstatSync(f.blob, { bigint: true });
  const stamp = createHash('sha256').update([st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs, st.birthtimeNs].join(':')).digest('hex');
  f.db.prepare('UPDATE core_library_receipt SET blob_revision=?').run(stamp);
  assert.equal((await f.request()).items[0].offlineVerifiedAtMs, item.offlineVerifiedAtMs);
  const { id, rootDir } = f.create();
  await f.finish(await f.request(endpoint(item), confirm(item, id), 202), 'failed');
  assert.equal(f.services.coreReceipts.getActive(id), null);
  assert.deepEqual(fs.readdirSync(join(rootDir, 'tmp')), []);
  assert.deepEqual(fs.readdirSync(join(rootDir, 'server')), []);
});
