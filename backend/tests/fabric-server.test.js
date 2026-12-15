import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { TransferCenter } from '../sources/transfer-center.mjs';
import { cacheKey } from '../sources/core-library.mjs';
import { capacity } from '../sources/operations.mjs';

const hash = (data, alg = 'sha256') => createHash(alg).update(data).digest('hex');
const version = '1.21.4';
const launcher = Buffer.from('synthetic launcher, never executed');
const body = Buffer.alloc(8 * 1024 ** 2 + 301, 39);
for (let offset = 0; offset < body.length; offset += 4096) body.writeUInt32LE(offset, offset);
const sha1 = hash(body, 'sha1');
const assertPrepared = dest => assert.equal(hash(fs.readFileSync(dest), 'sha1'), sha1);
const url = 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar';
const hosts = ['launchermeta.mojang.com', 'piston-meta.mojang.com', 'piston-data.mojang.com'];
const payload = { id: version, downloads: { server: { url, size: body.length, sha1 } } };
let tls;

before(() => {
  const root = fs.mkdtempSync(join(tmpdir(), 'fabric-cert-'));
  try {
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=' + hosts[0], '-addext', 'subjectAltName=' + hosts.map(h => 'DNS:' + h).join(','),
      '-keyout', 'key', '-out', 'cert'], { cwd: root, stdio: 'pipe' });
    tls = { cert: fs.readFileSync(join(root, 'cert')), key: fs.readFileSync(join(root, 'key')) };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function waitFor(predicate) {
  for (let n = 0; n < 400; n++) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail('timeout waiting for transfer');
}

async function fixture(t) {
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'fabric-server-'));
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const bus = new EventBus();
  const center = new TransferCenter(base);
  await center.initialize();
  const operations = new OperationService({ db, bus, transfers: center });
  const instances = new InstanceRepository(db);
  const instanceLocks = new InstanceLocks({ db });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks, allowTestInsert: true });
  const services = { instances, instanceLocks, coreReceipts, operations };
  const addInstance = () => {
    const id = randomUUID();
    const root = join(base, 'instances', id);
    const jar = join(root, 'server', 'server.jar');
    const folder = join(root, '.fabric', 'server');
    const dest = join(folder, version + '-server.jar');
    fs.mkdirSync(join(root, 'server'), { recursive: true });
    fs.writeFileSync(jar, launcher);
    fs.writeFileSync(join(root, '.mc-core.json'), '{"source":"display-only"}');
    fs.writeFileSync(join(root, 'eula.txt'), 'eula=false\n');
    instances.insert({ id, name: id, mcVersion: version, core: 'fabric', loaderVersion: '0.16.10', rootDir: root,
      state: 'stopped', createdAtMs: 1, updatedAtMs: 1 });
    const receipt = (installer = '1.1.2') => coreReceipts.recordFixture({
      instanceId: id, source: 'fabric', instanceCore: 'fabric', gameVersion: version,
      artifactSha256: hash(launcher), artifactSize: launcher.length,
      artifactSourceUrl: 'https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.16.10/' + installer + '/server/jar',
    }).receiptId;
    return { id, root, jar, folder, dest, receipt, receiptId: receipt() };
  };
  const a = addInstance(), b = addInstance();
  const operator = { scopes: ['read', 'operate'], instanceIds: [a.id] };
  const roles = { operator, other: { ...operator, instanceIds: [b.id] }, reader: { scopes: ['read'], instanceIds: null },
    peer: { ...operator }, admin: { scopes: ['read', 'operate', 'admin'], instanceIds: null } };
  const tokenStore = {
    verify(header) {
      const sessionId = header.slice(7);
      return Object.hasOwn(roles, sessionId) ? { ...roles[sessionId], sessionId } : null;
    },
    hasScope: (session, scope) => session.scopes.includes(scope),
  };
  const events = [], requests = [];
  const source = { data: structuredClone(payload) };
  const realPublish = bus.publish.bind(bus);
  bus.publish = (kind, data, scope) => {
    if (kind === 'operation.progress') events.push({ data, scope });
    return realPublish(kind, data, scope);
  };
  const upstream = https.createServer(tls, (req, res) => {
    const host = req.headers.host;
    requests.push({ host, path: req.url, range: req.headers.range });
    const raw = JSON.stringify(source.data) + '\n';
    const digest = hash(raw, 'sha1');
    if (host === hosts[0]) return res.end(JSON.stringify({ versions: [{ id: version, type: 'release', sha1: digest,
      url: source.entryUrl ?? 'https://' + hosts[1] + '/v1/packages/' + digest + '/' + version + '.json' }] }));
    if (host === hosts[1]) {
      source.onMetadata?.();
      return res.end(source.badManifest ? raw + ' ' : raw);
    }
    assert.equal(host, hosts[2]);
    if (source.redirect) { res.writeHead(302, { location: source.redirect }); return res.end(); }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    const data = source.badBody ? Buffer.alloc(body.length) : body;
    if (!range) return res.end(data);
    const start = Number(range[1]), end = Number(range[2]);
    res.writeHead(206, { 'Content-Length': end + 1 - start,
      'Content-Range': 'bytes ' + start + '-' + end + '/' + body.length, ETag: '"official"' });
    res.end(data.subarray(start, end + 1));
  });
  const port = await listen(upstream);
  const lookup = t.mock.method(dns, 'lookup', async host => {
    assert.ok(hosts.includes(host));
    return [{ address: '93.184.216.34', family: 4 }];
  });
  syncBuiltinESMExports();
  const request = https.request;
  t.mock.method(https, 'request', (options, cb) => {
    assert.ok(hosts.includes(options.hostname));
    assert.equal(options.method, 'GET');
    assert.equal(options.port, 443);
    assert.equal(options.headers.authorization, undefined);
    return request({ ...options, hostname: '127.0.0.1', port, ca: tls.cert, rejectUnauthorized: true }, cb);
  });
  const { server } = createApp({ config: { dataDir: base, port: 0, limits: { authFailuresPerMinute: 200 } },
    bus, tokenStore, services });
  const local = await listen(server);
  t.after(async () => {
    try {
      await Promise.all(operations.beginShutdown().map(op => op.done));
      assert.equal(capacity().active, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM instance_operation_lock').get().n, 0);
    } finally {
      for (const srv of [server, upstream]) {
        srv.closeAllConnections();
        await new Promise(resolve => srv.close(resolve));
      }
      lookup.mock.restore();
      syncBuiltinESMExports();
      db.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  async function api(path, value, role = 'operator', status = 200) {
    const res = await fetch('http://127.0.0.1:' + local + '/api/v1/' + path, {
      method: value === undefined ? 'GET' : 'POST', body: JSON.stringify(value),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + role },
    });
    const json = await res.json();
    assert.ok([].concat(status).includes(res.status), res.status + ' ' + JSON.stringify(json));
    return json;
  }
  const route = instance => 'instances/' + instance.id + '/core/fabric-server/';
  const plan = async (instance = a, role, status) => api(route(instance) + 'plan', {}, role, status);
  const prepare = async (ticket, instance = a, role, status = 202) =>
    api(route(instance) + 'prepare', { confirm: true, fingerprint: ticket.fingerprint }, role, status);
  const finish = async ({ operation }, state = 'succeeded') => {
    await operations.whenSettled(operation.id);
    const result = operations.get(operation.id);
    assert.equal(result.state, state, JSON.stringify(result.error));
    return result;
  };
  const files = () => requests.filter(req => req.host === hosts[2]);
  const cache = join(base, 'cache', 'fabric-server');
  return { base, a, b, db, instances, coreReceipts, operations, instanceLocks, center, roles, source,
    events, requests, api, route, plan, prepare, finish, files, cache };
}

test('explicit preview and preparation use one scoped resumable operation, independent copy, cache and idempotent check', async t => {
  const f = await fixture(t);
  const { a, b } = f;
  const before = f.instances.get(a.id);
  assert.equal((await f.api('meta')).capabilities.fabricServerPrepare, true);
  assert.equal(f.requests.length, 0);
  const { plan } = await f.plan();
  assert.deepEqual(plan, { gameVersion: version, sha1, size: body.length, ready: false, receiptId: a.receiptId, fingerprint: plan.fingerprint });
  assert.match(plan.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(f.files().length, 0);
  assert.ok(!fs.existsSync(a.folder));
  const admission = await f.prepare(plan);
  assert.equal(admission.kind, 'core.fabric.prepare');
  const result = await f.finish(admission);
  assert.equal(result.progress.phase, 'ready');
  assert.equal(f.center.list()[0].receivedBytes, body.length);
  assert.doesNotMatch(JSON.stringify([f.events, result]), /receivedBytes|elapsedMs/);
  assert.equal(result.instanceId, a.id);
  assert.equal(f.files().length, 2);
  assert.ok(f.files().every(req => req.range));
  assert.ok(f.events.every(e => e.scope?.instanceId === a.id));
  assert.doesNotMatch(JSON.stringify(f.events), /https:|private|\.jar|fingerprint/);
  assertPrepared(a.dest);
  assert.deepEqual(f.instances.get(a.id), before);
  assert.equal(f.coreReceipts.getActive(a.id).id, a.receiptId);
  assert.equal(fs.readFileSync(join(a.root, 'eula.txt'), 'utf8'), 'eula=false\n');
  assert.deepEqual(fs.readFileSync(a.jar), launcher);
  assert.equal(fs.readFileSync(join(a.root, '.mc-core.json'), 'utf8'), '{"source":"display-only"}');
  assert.ok(!fs.existsSync(b.folder));
  assert.equal((await f.plan()).plan.ready, true);
  const previous = fs.statSync(a.dest);
  await f.finish(await f.prepare((await f.plan()).plan));
  assert.equal(f.center.list()[0].receivedBytes, 0);
  assert.equal(fs.statSync(a.dest).ino, previous.ino);
  assert.equal((await f.prepare(plan, a, 'operator', 409)).error.code, 'FABRIC_PLAN_STALE');
  await f.finish(await f.prepare((await f.plan(b, 'other')).plan, b, 'other'));
  assert.equal(f.center.list()[0].receivedBytes, 0);
  assert.equal(f.files().length, 2);
  assert.notEqual(fs.statSync(b.dest).ino, previous.ino);
  assert.deepEqual(fs.readdirSync(f.cache), [sha1 + '.jar']);
  assert.equal(fs.statSync(a.dest).nlink, 1);
  assert.equal(fs.statSync(join(f.cache, sha1 + '.jar')).nlink, 1);
});

test('only a scoped operator can preview or confirm their own ticket, with no URL, version or path accepted', async t => {
  const f = await fixture(t);
  const path = f.route(f.a);
  for (const role of ['reader', 'other']) {
    await f.plan(f.a, role, 403);
    await f.prepare({ fingerprint: 'a'.repeat(64) }, f.a, role, 403);
  }
  await f.plan(f.a, 'missing', 401);
  await f.api(path + 'plan', undefined, 'operator', 405);
  await f.api(path + 'plan?x=1', {}, 'operator', 400);
  for (const field of ['path', 'url', 'gameVersion', 'receiptId', 'confirm']) {
    await f.api(path + 'plan', { [field]: true }, 'operator', 400);
  }
  for (const input of [{}, { confirm: false }, { confirm: true, fingerprint: 'a' },
    { confirm: true, fingerprint: 'a'.repeat(64), url }]) {
    await f.api(path + 'prepare', input, 'operator', 400);
  }
  assert.equal(f.requests.length, 0);
  const { plan } = await f.plan();
  for (const [instance, role] of [[f.a, 'peer'], [f.b, 'other'], [f.a, 'admin']]) {
    assert.equal((await f.prepare(plan, instance, role, 409)).error.code, 'FABRIC_PLAN_STALE');
  }
  assert.equal(f.requests.length, 2);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operation').get().n, 0);
});

test('requires stopped state, instance lock, current official launcher receipt and the installed bytes', async t => {
  const f = await fixture(t);
  const { a, db } = f;
  const state = db.prepare('UPDATE instance SET state=? WHERE id=?');
  state.run('running', a.id);
  assert.equal((await f.plan(a, 'operator', 409)).error.code, 'INSTANCE_RUNNING');
  state.run('stopped', a.id);
  const lock = await f.instanceLocks.acquire(a.id, { purpose: 'core-write' });
  try { assert.equal((await f.plan(a, 'operator', 409)).error.code, 'INSTANCE_BUSY'); }
  finally { await lock.release(); }
  const required = async () => assert.equal((await f.plan(a, 'operator', 409)).error.code, 'FABRIC_CORE_REQUIRED');
  fs.writeFileSync(a.jar, Buffer.alloc(launcher.length));
  await required();
  fs.writeFileSync(a.jar, launcher);
  db.prepare("UPDATE instance_core_receipt SET artifact_source_url = artifact_source_url || '?t=1' WHERE id=?").run(a.receiptId);
  await required();
  db.prepare("UPDATE instance_core_receipt SET status='revoked' WHERE id=?").run(a.receiptId);
  await required();
  assert.equal(f.requests.length, 0);
  a.receipt();
  const { plan } = await f.plan();
  a.receipt();
  assert.equal((await f.prepare(plan, a, 'operator', 409)).error.code, 'FABRIC_PLAN_STALE');
  assert.equal(f.files().length, 0);
});

test('refuses linked directories, hardlinks, dangling targets, temporary files and wrong existing bytes without changing any', async t => {
  const f = await fixture(t);
  const { a, b } = f;
  const reject = async (code = 'FABRIC_PATH_UNSAFE') => assert.equal((await f.plan(a, 'operator', 409)).error.code, code);
  const parent = join(a.root, '.fabric');
  fs.symlinkSync(b.root, parent);
  await reject();
  assert.equal(fs.readlinkSync(parent), b.root);
  fs.unlinkSync(parent);
  fs.mkdirSync(parent);
  fs.symlinkSync(b.root, a.folder);
  await reject();
  fs.unlinkSync(a.folder);
  fs.mkdirSync(a.folder);
  fs.symlinkSync(join(b.root, 'absent'), a.dest);
  await reject();
  fs.unlinkSync(a.dest);
  fs.linkSync(b.jar, a.dest);
  await reject();
  fs.unlinkSync(a.dest);
  fs.linkSync(a.jar, join(a.root, 'linked'));
  await reject();
  fs.unlinkSync(join(a.root, 'linked'));
  fs.writeFileSync(a.dest + '.tmp', 'in use');
  await reject('FABRIC_SERVER_TEMP');
  assert.equal(fs.readFileSync(a.dest + '.tmp', 'utf8'), 'in use');
  fs.unlinkSync(a.dest + '.tmp');
  assert.equal(f.requests.length, 0);
  fs.writeFileSync(a.dest, Buffer.alloc(body.length));
  await reject('FABRIC_SERVER_CONFLICT');
  assert.equal(hash(fs.readFileSync(a.dest)), hash(Buffer.alloc(body.length)));
  assert.equal(f.files().length, 0);
  assert.deepEqual(fs.readFileSync(b.jar), launcher);
});

function interrupted(f, contents = 'unfinished') {
  const { a } = f;
  f.instances.setState(a.id, 'stopped', 'repair-after-crash', Date.now());
  fs.mkdirSync(a.folder, { recursive: true });
  const tmp = a.dest + '.tmp';
  fs.writeFileSync(tmp, contents, { flag: 'wx' });
  return tmp;
}

test('a crash repair leaves the launcher temp untouched, downloads independently and rechecks the final JAR', async t => {
  const f = await fixture(t);
  const { a } = f;
  const receiptId = a.receipt('1.0.1');
  const tmp = interrupted(f, 'private interrupted bytes');
  fs.chmodSync(tmp, 0);
  fs.utimesSync(tmp, 1, 2);
  const original = fs.lstatSync(tmp, { bigint: true });
  const before = f.instances.get(a.id);
  await f.plan(a, 'other', 403);
  await f.plan(a, 'reader', 403);
  const { plan } = await f.plan();
  assert.deepEqual(plan, { gameVersion: version, sha1, size: body.length, receiptId, fingerprint: plan.fingerprint,
    ready: false, retainedTempBytes: Number(original.size) });
  await f.api(f.route(a) + 'prepare', { confirm: true, fingerprint: plan.fingerprint, retainedTempBytes: 1 }, 'operator', 400);
  assert.equal((await f.prepare(plan, a, 'peer', 409)).error.code, 'FABRIC_PLAN_STALE');
  assert.equal(f.files().length, 0);
  const result = await f.finish(await f.prepare(plan));
  assert.equal(f.files().length, 2);
  assertPrepared(a.dest);
  const target = fs.statSync(a.dest);
  assert.notEqual(BigInt(target.ino), original.ino);
  const ready = (await f.plan()).plan;
  assert.ok(ready.ready);
  assert.equal(ready.retainedTempBytes, plan.retainedTempBytes);
  await f.finish(await f.prepare(ready));
  assert.equal(fs.statSync(a.dest).ino, target.ino);
  assert.equal(f.files().length, 2);
  assert.deepEqual(f.instances.get(a.id), before);
  assert.equal(fs.readFileSync(join(a.root, 'eula.txt'), 'utf8'), 'eula=false\n');
  assert.deepEqual(fs.readFileSync(a.jar), launcher);
  assert.doesNotMatch(JSON.stringify([plan, ready, result, f.events]), /\.tmp|\.fabric\/|private interrupted/);
  assert.deepEqual(fs.lstatSync(tmp, { bigint: true }), original);
  fs.chmodSync(tmp, 0o600);
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'private interrupted bytes');
  fs.writeFileSync(a.dest, 'different final file');
  assert.equal((await f.plan(a, 'operator', 409)).error.code, 'FABRIC_SERVER_CONFLICT');
  assert.equal(fs.readFileSync(a.dest, 'utf8'), 'different final file');
});

test('only protected maintenance may retain a same-owner single regular file within the official size', async t => {
  const f = await fixture(t);
  const { a, instances } = f;
  const tmp = interrupted(f, '');
  const reject = async (code = 'FABRIC_PATH_UNSAFE') => {
    const { error } = await f.plan(a, 'operator', 409);
    assert.equal(error.code, code);
    assert.doesNotMatch(JSON.stringify(error), /\.tmp|\.fabric|private/);
  };
  for (const reason of [null, 'stop-save-unconfirmed', 'stop-forced']) {
    instances.setState(a.id, 'stopped', reason, Date.now());
    await reject('FABRIC_SERVER_TEMP');
  }
  instances.setState(a.id, 'crashed', 'repair-after-crash', Date.now());
  await reject('INSTANCE_RUNNING');
  instances.setState(a.id, 'stopped', 'repair-after-crash', Date.now());
  const lstat = fs.lstatSync;
  for (const foreign of [tmp, a.folder]) {
    const mock = t.mock.method(fs, 'lstatSync', (path, options) => {
      const st = lstat(path, options);
      if (path === foreign && options?.bigint) st.uid += 1n;
      return st;
    });
    try { await reject(); } finally { mock.mock.restore(); }
  }
  fs.unlinkSync(tmp);
  fs.mkdirSync(tmp);
  await reject();
  fs.rmdirSync(tmp);
  fs.symlinkSync(f.b.jar, tmp);
  await reject();
  fs.unlinkSync(tmp);
  fs.linkSync(f.b.jar, tmp);
  await reject();
  fs.unlinkSync(tmp);
  fs.renameSync(a.folder, a.folder + '.old');
  fs.symlinkSync(a.folder + '.old', a.folder);
  await reject();
  fs.unlinkSync(a.folder);
  fs.renameSync(a.folder + '.old', a.folder);
  assert.equal(f.requests.length, 0);
  fs.writeFileSync(tmp, '');
  fs.truncateSync(tmp, body.length + 1);
  await reject('FABRIC_SERVER_TEMP');
  assert.equal(fs.statSync(tmp).size, body.length + 1);
  fs.truncateSync(tmp, 0);
  assert.equal((await f.plan()).plan.retainedTempBytes, 0);
  assert.equal(f.files().length, 0);
  assert.deepEqual(fs.readFileSync(f.b.jar), launcher);
});

test('unstable temp, changed identity, new or missing temp and leaving maintenance invalidate the preview', async t => {
  const f = await fixture(t);
  const { a } = f;
  const tmp = interrupted(f);
  f.source.onMetadata = () => fs.appendFileSync(tmp, 'growing');
  assert.equal((await f.plan(a, 'operator', 409)).error.code, 'FABRIC_PLAN_STALE');
  delete f.source.onMetadata;
  const reject = async (change, code = 'FABRIC_PLAN_STALE') => {
    const { plan } = await f.plan();
    change();
    assert.equal((await f.prepare(plan, a, 'operator', 409)).error.code, code);
    assert.ok(!fs.existsSync(a.dest));
  };
  fs.utimesSync(tmp, 1, 2);
  await reject(() => {
    fs.writeFileSync(tmp, 'unfinishedchanged');
    fs.utimesSync(tmp, 1, 2);
  });
  await reject(() => {
    fs.renameSync(tmp, tmp + '.old');
    fs.writeFileSync(tmp, 'unfinishedchanged');
    fs.utimesSync(tmp, 1, 2);
  });
  await reject(() => fs.unlinkSync(tmp));
  await reject(() => { fs.writeFileSync(tmp, 'new'); fs.unlinkSync(tmp); });
  await reject(() => fs.writeFileSync(tmp, 'new'));
  await reject(() => f.instances.setState(a.id, 'stopped', null, Date.now()), 'FABRIC_SERVER_TEMP');
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'new');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operation').get().n, 0);
});

test('temp identity must survive upstream lookup, paused network I/O and final commit', async t => {
  const f = await fixture(t);
  const { a } = f;
  const tmp = interrupted(f);
  const { plan } = await f.plan();
  f.source.onMetadata = () => fs.appendFileSync(tmp, '1');
  const fail = async admission => {
    const result = await f.finish(admission, 'failed');
    assert.equal(result.error.code, 'FABRIC_PLAN_STALE');
    assert.ok(!fs.existsSync(a.dest));
  };
  await fail(await f.prepare(plan));
  delete f.source.onMetadata;
  assert.equal(f.files().length, 0);
  const job = await pauseInFlight(f);
  fs.appendFileSync(tmp, '2');
  await f.center.configure({ limitKiBps: 0 });
  await f.api('transfers/' + job.operation.id + '/resume', {});
  await fail(job);
  const commit = f.operations.beginCommit.bind(f.operations);
  t.mock.method(f.operations, 'beginCommit', op => {
    commit(op);
    fs.appendFileSync(tmp, '3');
  });
  await fail(await f.prepare((await f.plan()).plan));
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'unfinished123');
  assert.deepEqual(fs.readdirSync(f.cache), [sha1 + '.jar']);
});

test('even a complete temp cannot rescue a bad hash or replace a concurrent final file', async t => {
  const f = await fixture(t);
  const tmp = interrupted(f, body);
  fs.utimesSync(tmp, 1, 2);
  const original = fs.lstatSync(tmp, { bigint: true });
  const fail = async () => {
    const { plan } = await f.plan();
    assert.equal(plan.retainedTempBytes, body.length);
    assert.equal(plan.ready, false);
    return f.finish(await f.prepare(plan), 'failed');
  };
  f.source.badBody = true;
  assert.equal((await fail()).error.code, 'HASH_MISMATCH');
  assert.ok(f.files().length > 0);
  assert.ok(!fs.existsSync(f.a.dest));
  assert.deepEqual(fs.readdirSync(f.cache), []);
  f.source.badBody = false;
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (src, dest) => {
    if (dest === f.a.dest) fs.writeFileSync(dest, 'concurrent', { flag: 'wx' });
    link(src, dest);
  });
  assert.equal((await fail()).error.code, 'FABRIC_SERVER_CONFLICT');
  assert.equal(fs.readFileSync(f.a.dest, 'utf8'), 'concurrent');
  assert.deepEqual(fs.lstatSync(tmp, { bigint: true }), original);
  assertPrepared(tmp);
  assert.deepEqual(fs.readdirSync(f.cache), [sha1 + '.jar']);
});

test('checks manifest bytes, version, exact object URL, length and preview drift before starting the file', async t => {
  const f = await fixture(t);
  const reject = async (step = 'version') => {
    const { error } = await f.plan(f.a, 'operator', 502);
    assert.equal(error.code, 'FABRIC_SOURCE_UNAVAILABLE');
    assert.deepEqual(error.details, { source: 'mojang', step, reason: 'invalid' });
    assert.doesNotMatch(JSON.stringify(error), /https:|private|\.jar|token/);
  };
  f.source.entryUrl = 'https://piston-meta.mojang.com/other';
  await reject('versions');
  assert.equal(f.requests.length, 1);
  delete f.source.entryUrl;
  f.source.badManifest = true;
  await reject();
  f.source.badManifest = false;
  f.source.data.id = '1.21.3';
  await reject();
  f.source.data.id = version;
  const server = f.source.data.downloads.server;
  for (const patch of [{ url: url + '?token=private' }, { url: 'https://example.org/file' },
    { size: -1 }, { size: 300 * 1024 ** 2 }, { sha1: 'f'.repeat(40) }]) {
    Object.assign(server, patch);
    await reject();
    Object.assign(server, payload.downloads.server);
  }
  const { plan } = await f.plan();
  server.size++;
  const result = await f.finish(await f.prepare(plan), 'failed');
  assert.equal(result.error.code, 'FABRIC_PLAN_STALE');
  assert.equal(f.files().length, 0);
  assert.ok(!fs.existsSync(f.a.folder));
});

async function pauseInFlight(f) {
  await f.center.configure({ limitKiBps: 512 });
  const { plan } = await f.plan();
  const admission = await f.prepare(plan);
  const { id } = admission.operation;
  await waitFor(() => f.center.list().some(task => task.id === id && task.bytes > 65536));
  const task = (await f.api('transfers')).items.find(row => row.id === id);
  assert.equal(task.kind, 'core.fabric.prepare');
  assert.equal(task.phase, 'download');
  assert.equal(task.total, body.length);
  assert.equal(task.pausable, true);
  assert.equal((await f.api('transfers', undefined, 'other')).items.length, 0);
  await f.api('transfers/' + id + '/pause', {}, 'other', 404);
  await f.api('operations/' + id, undefined, 'other', 403);
  await f.api('operations/' + id + '/cancel', {}, 'other', 403);
  await f.api('transfers/' + id + '/pause', {});
  await waitFor(() => capacity().active === 0);
  assert.equal(f.center.list().find(row => row.id === id).state, 'paused');
  assert.equal((await f.prepare(plan, f.a, 'operator', 409)).error.code, 'INSTANCE_BUSY');
  assert.equal((await f.plan(f.a, 'operator', 409)).error.code, 'INSTANCE_BUSY');
  const lock = await f.instanceLocks.acquire(f.a.id, { purpose: 'core-write' });
  await lock.release();
  assert.ok(!fs.existsSync(f.a.dest));
  return admission;
}

test('a pause drains all requests and releases the worker and instance; resume continues checked ranges', async t => {
  const f = await fixture(t);
  const admission = await pauseInFlight(f);
  const n = f.files().length;
  await f.center.configure({ limitKiBps: 0 });
  await f.api('transfers/' + admission.operation.id + '/resume', {});
  await f.finish(admission);
  assert.ok(f.files().slice(n).some(req => /^bytes=[1-9]/.test(req.range)));
  assert.ok(f.center.list()[0].resumedBytes > 0);
  assertPrepared(f.a.dest);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operation').get().n, 1);
});

test('explicit cancellation during pause leaves no published jar or partial; restart never replays an operation', async t => {
  const f = await fixture(t);
  const admission = await pauseInFlight(f);
  await f.api('operations/' + admission.operation.id + '/cancel', {});
  await f.finish(admission, 'cancelled');
  assert.ok(!fs.existsSync(f.a.folder));
  assert.deepEqual(fs.readdirSync(f.cache), []);
  assert.deepEqual((await f.center.listPartials()).items, []);
  const requests = f.requests.length;
  const op = f.operations.create({ kind: 'core.fabric.prepare', instanceId: f.a.id });
  const fresh = new OperationService({ db: f.db, transfers: f.center, bus: new EventBus() });
  fresh.reconcileInterruptedFabricPreparations();
  assert.equal(fresh.get(op.id).error.code, 'FABRIC_PREPARE_INTERRUPTED');
  assert.equal(fresh.get(admission.operation.id).state, 'cancelled');
  assert.equal(f.requests.length, requests);
});

test('shutdown keeps only a checkpoint and a new explicit preview and operation can reuse its verified ranges', async t => {
  const f = await fixture(t);
  const admission = await pauseInFlight(f);
  await Promise.all(f.operations.beginShutdown().map(op => op.done));
  await f.finish(admission, 'cancelled');
  assert.ok(!fs.existsSync(f.a.folder));
  const { items } = await f.center.listPartials();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'core.fabric.prepare');
  assert.ok(items[0].bytes > 0 && items[0].bytes < body.length);
  assert.equal(items[0].resumeKind, undefined);
  f.operations.resumeAfterShutdown();
  await f.center.configure({ limitKiBps: 0 });
  await f.finish(await f.prepare((await f.plan()).plan));
  assert.equal(f.center.list()[0].resumedBytes, items[0].bytes);
  assert.deepEqual((await f.center.listPartials()).items, []);
  assertPrepared(f.a.dest);
});

test('pinned transfers reject redirects and bad hashes, leave no file and allow an explicit retry', async t => {
  const f = await fixture(t);
  f.source.redirect = url + '?token=private';
  const first = await f.finish(await f.prepare((await f.plan()).plan), 'failed');
  assert.equal(first.error.code, 'FABRIC_DOWNLOAD_FAILED');
  assert.ok(f.files().every(req => req.path === new URL(url).pathname));
  assert.doesNotMatch(JSON.stringify(first), /https:|private|\.jar|token/);
  f.source.redirect = null;
  f.source.badBody = true;
  const second = await f.finish(await f.prepare((await f.plan()).plan), 'failed');
  assert.equal(second.error.code, 'HASH_MISMATCH');
  assert.ok(!fs.existsSync(f.a.folder));
  assert.deepEqual(fs.readdirSync(f.cache), []);
  assert.deepEqual((await f.center.listPartials()).items, []);
  f.source.badBody = false;
  await f.finish(await f.prepare((await f.plan()).plan));
  assertPrepared(f.a.dest);
});

function installLibraryRecord(f) {
  const key = cacheKey({ source: 'mojang', url, size: body.length, hashes: { sha1 } });
  const sha256 = hash(body);
  const collection = join(f.base, 'cache', 'core-library');
  const root = join(f.base, 'cache', 'artifacts', sha256);
  fs.mkdirSync(collection, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const blob = join(root, 'blob');
  const index = join(collection, key + '.json');
  fs.writeFileSync(blob, body, { mode: 0o444 });
  fs.writeFileSync(index, JSON.stringify({ key, sha256, size: body.length, gameVersion: version,
    build: version, source: 'mojang', fileName: 'minecraft-server-1.21.4.jar', downloadedAtMs: 100 }));
  return { blob, index };
}

test('uses an existing Vanilla library artifact read-only and refuses a corrupted or linked cache', async t => {
  const f = await fixture(t);
  const { blob, index } = installLibraryRecord(f);
  const record = fs.readFileSync(index, 'utf8');
  await f.finish(await f.prepare((await f.plan()).plan));
  assertPrepared(f.a.dest);
  assert.notEqual(fs.statSync(f.a.dest).ino, fs.statSync(blob).ino);
  assert.deepEqual(fs.readdirSync(f.cache), []);
  const reject = async () => f.finish(await f.prepare((await f.plan(f.b, 'other')).plan, f.b, 'other'), 'failed');
  fs.chmodSync(blob, 0o600);
  fs.writeFileSync(blob, Buffer.alloc(body.length));
  fs.chmodSync(blob, 0o444);
  assert.equal((await reject()).error.code, 'HASH_MISMATCH');
  fs.unlinkSync(blob);
  fs.symlinkSync(f.a.dest, blob);
  assert.equal((await reject()).error.code, 'FABRIC_PATH_UNSAFE');
  assert.equal(fs.readFileSync(index, 'utf8'), record);
  assert.ok(!fs.existsSync(f.b.folder));
  assert.equal(f.files().length, 0);
  assert.deepEqual(fs.readdirSync(f.cache), []);
});

test('on final lock reacquisition, a started instance, different launcher, changed directory or new .tmp blocks publication', async t => {
  const f = await fixture(t);
  const { a } = f;
  fs.mkdirSync(a.folder, { recursive: true });
  let modify;
  const progress = f.operations.progress.bind(f.operations);
  t.mock.method(f.operations, 'progress', (op, p) => {
    progress(op, p);
    if (p.phase === 'preparing') modify();
  });
  const reject = async (code, change) => {
    modify = change;
    const result = await f.finish(await f.prepare((await f.plan()).plan), 'failed');
    assert.equal(result.error.code, code);
    assert.ok(!fs.existsSync(a.dest));
    assert.deepEqual(fs.readdirSync(f.cache), [sha1 + '.jar']);
  };
  const state = f.db.prepare('UPDATE instance SET state=? WHERE id=?');
  await reject('INSTANCE_RUNNING', () => state.run('running', a.id));
  state.run('stopped', a.id);
  await reject('FABRIC_PLAN_STALE', () => a.receipt());
  await reject('FABRIC_PLAN_STALE', () => fs.writeFileSync(a.jar, 'replaced'));
  fs.writeFileSync(a.jar, launcher);
  await reject('FABRIC_PLAN_STALE', () => {
    fs.renameSync(a.folder, a.folder + '.old');
    fs.mkdirSync(a.folder);
  });
  await reject('FABRIC_SERVER_TEMP', () => fs.writeFileSync(a.dest + '.tmp', 'owned'));
  assert.equal(fs.readFileSync(a.dest + '.tmp', 'utf8'), 'owned');
  assert.equal(f.files().length, 2);
});

test('last-moment permission loss, credential revocation and unexpected files cannot publish or replace data', async t => {
  const f = await fixture(t);
  const { a, roles } = f;
  installLibraryRecord(f);
  const commit = f.operations.beginCommit.bind(f.operations);
  let change;
  t.mock.method(f.operations, 'beginCommit', op => {
    commit(op);
    change();
  });
  const reject = async (code, fn) => {
    change = fn;
    const op = await f.finish(await f.prepare((await f.plan()).plan), 'failed');
    assert.equal(op.error.code, code);
    assert.deepEqual(fs.readdirSync(f.cache), []);
    assert.doesNotMatch(JSON.stringify(op.error), /https:|\.jar|token|private/);
  };
  await reject('INSTANCE_FORBIDDEN', () => { roles.operator.instanceIds = []; });
  assert.ok(!fs.existsSync(a.folder));
  roles.operator.instanceIds = [a.id];
  const session = roles.operator;
  await reject('UNAUTHORIZED', () => { delete roles.operator; });
  roles.operator = session;
  assert.ok(!fs.existsSync(a.folder));
  fs.mkdirSync(a.folder, { recursive: true });
  await reject('FABRIC_PLAN_STALE', () => fs.writeFileSync(a.dest, 'belongs to player'));
  assert.equal(fs.readFileSync(a.dest, 'utf8'), 'belongs to player');
});

test('atomic link refuses a concurrent writer; disk errors reclaim only empty directories we created', async t => {
  const f = await fixture(t);
  const { a } = f;
  const link = fs.linkSync;
  let race = false;
  t.mock.method(fs, 'linkSync', (source, dest) => {
    if (dest === a.dest) {
      if (!race) throw Object.assign(new Error('private failure'), { code: 'ENOSPC' });
      fs.writeFileSync(dest, 'other owner', { flag: 'wx' });
    }
    link(source, dest);
  });
  const fail = async () => f.finish(await f.prepare((await f.plan()).plan), 'failed');
  const result = await fail();
  assert.equal(result.error.code, 'ENOSPC');
  assert.doesNotMatch(result.error.message, /private/);
  assert.ok(!fs.existsSync(join(a.root, '.fabric')));
  assert.deepEqual(fs.readdirSync(f.cache), [sha1 + '.jar']);
  race = true;
  assert.equal((await fail()).error.code, 'FABRIC_SERVER_CONFLICT');
  assert.equal(fs.readFileSync(a.dest, 'utf8'), 'other owner');
  assert.deepEqual(fs.readdirSync(f.cache), [sha1 + '.jar']);
  assert.equal(f.files().length, 2);
});

test('a launcher change during metadata lookup prevents file requests; concurrent confirmations start a single operation', async t => {
  const f = await fixture(t);
  const first = await f.plan();
  f.source.onMetadata = () => f.a.receipt();
  const result = await f.finish(await f.prepare(first.plan), 'failed');
  assert.equal(result.error.code, 'FABRIC_PLAN_STALE');
  assert.equal(f.files().length, 0);
  delete f.source.onMetadata;
  const { plan } = await f.plan();
  const submit = () => f.prepare(plan, f.a, 'operator', [202, 409]);
  const attempts = await Promise.all([submit(), submit()]);
  const accepted = attempts.filter(item => item.operation);
  assert.equal(accepted.length, 1);
  assert.ok(['INSTANCE_BUSY', 'FABRIC_PLAN_STALE'].includes(attempts.find(item => item.error).error.code));
  await f.finish(accepted[0]);
  assert.equal(f.files().length, 2);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operation').get().n, 2);
});

test('expired tickets fail before network I/O, and cache symlinks or damaged bytes are never replaced', async t => {
  const f = await fixture(t);
  const { plan } = await f.plan();
  const then = Date.now() + 601_000;
  const clock = t.mock.method(Date, 'now', () => then);
  try { assert.equal((await f.prepare(plan, f.a, 'operator', 409)).error.code, 'FABRIC_PLAN_STALE'); }
  finally { clock.mock.restore(); }
  assert.equal(f.requests.length, 2);
  fs.mkdirSync(join(f.base, 'cache'), { recursive: true });
  fs.symlinkSync(f.b.root, f.cache);
  const reject = async () => f.finish(await f.prepare((await f.plan()).plan), 'failed');
  assert.equal((await reject()).error.code, 'FABRIC_PATH_UNSAFE');
  assert.equal(fs.readlinkSync(f.cache), f.b.root);
  fs.unlinkSync(f.cache);
  fs.mkdirSync(f.cache);
  const path = join(f.cache, sha1 + '.jar');
  fs.writeFileSync(path, 'bad cache', { mode: 0o444 });
  assert.equal((await reject()).error.code, 'HASH_MISMATCH');
  assert.equal(fs.readFileSync(path, 'utf8'), 'bad cache');
  assert.equal(f.files().length, 0);
  assert.ok(!fs.existsSync(f.a.folder));
});

test('an administrator resuming a paused transfer cannot reinstate the original caller’s revoked credential', async t => {
  const f = await fixture(t);
  const job = await pauseInFlight(f);
  const count = f.files().length;
  delete f.roles.operator;
  await f.api('transfers/' + job.operation.id + '/resume', {}, 'admin');
  const result = await f.finish(job, 'failed');
  assert.equal(result.error.code, 'UNAUTHORIZED');
  assert.equal(f.files().length, count);
  assert.deepEqual(fs.readdirSync(f.cache), []);
  assert.ok(!fs.existsSync(f.a.folder));
});
