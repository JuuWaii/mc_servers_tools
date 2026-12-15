import assert from 'node:assert/strict';
import child from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { createTokenStore, generateToken } from '../auth/token.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository, JavaBindingRepository, RuntimeRepository } from '../db/repositories.js';
import { JavaService } from '../runtime/java-service.js';
import { nativeJavaArch } from '../runtime/java.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const host = nativeJavaArch();
const foreign = host === 'arm64' ? 'x86_64' : 'arm64';
const route = '/runtimes/rebind';
const confirmation = (input, plan) => ({ ...input, confirm: true, planHash: plan.planHash });

// A Mach-O header for the existing read-only native inspection. Never executable code.
function header(arch = host) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  return bytes;
}

async function fixture(t) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'blockisle-rebind-')));
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const audit = new AuditRepository(db);
  const bus = new EventBus();
  const java = new JavaService({ dataDir, instances, runtimes, bindings, audit, bus });
  const admin = generateToken();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const config = { ...loadConfig({ MC001_DATA_DIR: dataDir }), remoteEnabled: true, remoteOrigins: ['https://remote.invalid'] };
  const { server } = createApp({ config, tokenStore, services: { javaService: java, instances }, staticDir: dataDir });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function request(body, status = 200, { path = route, method = 'POST', token = admin, headers } = {}) {
    // Preserve the raw request target, including an empty query suffix.
    const req = httpRequest({ hostname: '127.0.0.1', port: server.address().port, path: '/api/v1' + path,
      method, headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }), ...headers },
    });
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
    const [response] = await once(req, 'response');
    let json = '';
    for await (const chunk of response.setEncoding('utf8')) json += chunk;
    const data = JSON.parse(json);
    assert.ok([].concat(status).includes(response.statusCode), path + ' ' + response.statusCode + ' ' + JSON.stringify(data.error));
    assert.equal(response.headers['cache-control'], 'no-store');
    if (path !== '/runtimes') {
      assert.doesNotMatch(JSON.stringify(data), /PRIVATE|token|path|argv|start_token|launchPlan|pid|https?:/i);
      assert.ok(!JSON.stringify(data).includes(admin));
    }
    return data;
  }
  const list = options => request(undefined, 200, { path: '/runtimes', method: 'GET', ...options });

  function runtime(id, fields = {}) {
    const file = join(dataDir, 'runtimes', id, 'bin', 'java');
    return runtimes.insert({ id, kind: 'managed', state: 'active', vendor: 'PRIVATE vendor',
      major: 21, version: '21.0.9+10', arch: host, binaryArch: host, absPath: file, realPath: file,
      sha256: 'a'.repeat(64), verifiedAtMs: 2, createdAtMs: 1, updatedAtMs: 2, ...fields });
  }
  const from = runtime('managed-old', { state: 'missing', arch: foreign, binaryArch: foreign });
  const to = runtime('managed-temurin-21.0.9+10-' + host);
  fs.mkdirSync(dirname(to.realPath), { recursive: true });
  fs.writeFileSync(to.realPath, header(), { mode: 0o700 });
  function bind(id, rt = from, resolvedAbsPath = rt.realPath) {
    bindings.retireActive(id, 2);
    const binding = bindings.insert({ id: randomUUID(), instanceId: id, runtimeId: rt.id, resolvedAbsPath,
      resolvedVendor: rt.vendor, resolvedVersion: rt.version, resolvedArch: rt.arch,
      resolvedAtMs: 2, activatedAtMs: 2, checksum: rt.sha256, launchPlanJson: '{"argv":["PRIVATE"]}' });
    instances.updateJavaBinding(id, binding.id, 2);
  }
  function instance(name, fields = {}) {
    const id = randomUUID();
    instances.insert({ id, name, mcVersion: '1.21.4', core: 'fabric', state: 'stopped',
      rootDir: join(dataDir, 'PRIVATE', id), createdAtMs: 1, updatedAtMs: 2, ...fields });
    bind(id);
    return id;
  }
  function record(id, rt = from) {
    db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms,bound_runtime_id) ' +
      'VALUES (?,999999,?,?,1,?)').run(id, 'PRIVATE token', rt.realPath, rt.id);
  }
  const a = instance('甲服');
  const b = instance('乙服', { state: 'running', mcVersion: '1.21.1', core: 'neoforge', loaderVersion: '21.1.268' });
  const input = { fromRuntimeId: from.id, toRuntimeId: to.id, instanceIds: [b, a], confirm: false };
  const snapshot = () => ['instance', 'instance_java_binding', 'instance_process', 'audit_log', 'runtime_java']
    .map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
  return { db, instances, runtimes, bindings, audit, bus, java, tokenStore, admin, request, list,
    runtime, from, to, bind, instance, record, a, b, input, snapshot };
}

test('local preview is read-only, preserves request order and changes only the next launch in one commit', async t => {
  const { db, audit, java, bus, bindings, instances, record, instance, from, to, a, b, request, list, input, snapshot } = await fixture(t);
  const sentinel = t.mock.method(child, 'spawnSync', () => { throw new Error('unexpected execution'); });
  syncBuiltinESMExports();
  t.after(() => { sentinel.mock.restore(); syncBuiltinESMExports(); });
  const peer = instance('未选实例');
  record(b, to); // A different running Java must not hide a process or change eligibility.
  db.prepare('INSERT INTO instance_lock(instance_id,owner_pid) VALUES (?,999999)').run(b);
  const proc = db.prepare('SELECT * FROM instance_process').get();
  const before = snapshot();
  assert.equal((await list()).canRebindMany, true);
  db.exec('PRAGMA query_only=ON');
  const plan = await request(input);
  assert.match(plan.planHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan, { applied: false, fromRuntimeId: from.id, toRuntimeId: to.id, planHash: plan.planHash, items: [
    { instanceId: b, name: '乙服', mcVersion: '1.21.1', running: true },
    { instanceId: a, name: '甲服', mcVersion: '1.21.4', running: false },
  ] });
  assert.deepEqual(await request(input), plan);
  assert.deepEqual(snapshot(), before);
  assert.equal(bus.seq, 0);
  db.exec('PRAGMA query_only=OFF');
  const observed = [];
  bus.subscribe(event => observed.push([event.instanceId, db.isTransaction, ...[a, b].map(id => bindings.activeForInstance(id).runtimeId)]));
  const apply = confirmation(input, plan);
  assert.deepEqual(await request(apply), { ...plan, applied: true });
  assert.deepEqual(observed, [b, a].map(id => [id, false, to.id, to.id]));
  assert.deepEqual(bus.ring.map(e => [e.topic, e.instanceId, e.data]), [b, a].map(instanceId => [
    'instance.javaBinding.changed', instanceId, { instanceId, bindingId: instances.get(instanceId).javaBindingId, runtimeId: to.id },
  ]));
  for (const id of [a, b]) {
    const active = bindings.activeForInstance(id);
    assert.equal(active.id, instances.get(id).javaBindingId);
    assert.equal(active.resolvedAbsPath, to.realPath);
    assert.equal(active.checksum, to.sha256);
    assert.equal(JSON.parse(active.launchPlanJson).runtimeId, to.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM instance_java_binding WHERE instance_id=? AND retired_at_ms IS NOT NULL').get(id).n, 1);
  }
  assert.equal(bindings.activeForInstance(peer).runtimeId, from.id);
  assert.equal(instances.get(b).state, 'running');
  assert.deepEqual(db.prepare('SELECT * FROM instance_process').get(), proc);
  assert.equal(java.bindingFor(b).javaBindingRunning.runtimeId, to.id);
  const entries = audit.list();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].requestId, entries[1].requestId);
  for (const entry of entries) {
    assert.equal(entry.actor, 'local-shell');
    assert.equal(entry.action, 'instance.javaBinding.set');
    assert.equal(entry.detail.from.runtimeId, from.id);
    assert.equal(entry.detail.to.runtimeId, to.id);
    assert.equal(entry.detail.compatibility.ok, true);
  }
  assert.equal(sentinel.mock.callCount(), 0);
  const committed = snapshot();
  assert.equal((await request(apply, 409)).error.code, 'CONFLICT');
  assert.deepEqual(snapshot(), committed);
  assert.equal(bus.seq, 2);
});

test('an old JVM keeps its runtime while an explicit batch and a single binding use the same launch plan', async t => {
  const { java, request, db, input, a, b, record, from, to } = await fixture(t);
  record(b, from);
  const batch = { ...input, instanceIds: [b] };
  const plan = await request(batch);
  assert.equal(plan.items[0].running, true);
  await request(confirmation(batch, plan));
  assert.equal(java.bindingFor(b).javaBindingRunning.runtimeId, from.id);
  assert.equal(java.bindingFor(b).javaBinding.runtimeId, to.id);
  assert.deepEqual(java.instanceReferences(from.id).items.find(row => row.instanceId === b), {
    instanceId: b, name: '乙服', mcVersion: '1.21.1', configured: false, running: true,
  });
  const preview = java.setBinding(a, { runtimeId: to.id });
  assert.equal(preview.applied, false);
  const result = java.setBinding(a, { runtimeId: to.id, confirm: true });
  assert.deepEqual(result.preview, preview.preview);
  assert.deepEqual(result.binding, java.bindingFor(a).javaBinding);
  for (const id of [a, b]) {
    const row = java.bindingFor(id);
    assert.equal(row.effectiveLaunchPlan.absPath, to.realPath);
    assert.equal(row.javaBinding.verified, true);
    assert.equal(row.javaBinding.sha256, to.sha256);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM instance_process').get().n, 1);
});

test('a paired admin, forwarded connection, incomplete scope or changed session cannot inspect or commit a batch', async t => {
  const { tokenStore, list, request, java, input, a, snapshot } = await fixture(t);
  const apply = confirmation(input, await request(input));
  const method = t.mock.method(java, 'rebindMany');
  const full = ['read', 'operate', 'admin'];
  const pair = (scopes, instanceIds = null) => tokenStore.redeem(tokenStore.createPairingCode({ scopes, instanceIds })).token;
  const options = [
    { token: pair(full) }, { token: pair(full, [a]) }, { token: pair(['read', 'admin']) },
    { headers: { 'x-forwarded-for': '127.0.0.1' } }, { headers: { via: 'proxy' } },
    { headers: { origin: 'https://remote.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
  ];
  const before = snapshot();
  for (const choice of options) {
    assert.equal((await list(choice)).canRebindMany, false);
    await request({}, 403, choice);
    await request(apply, 403, choice);
  }
  await request(input, 401, { token: null });
  const original = tokenStore.verify;
  const verify = t.mock.method(tokenStore, 'verify');
  for (const change of [{ instanceIds: [a] }, ...full.map(scope => ({ scopes: full.filter(s => s !== scope) })),
    { sessionId: 'switched' }, { actor: 'switched' }, null]) {
    let checks = 0;
    verify.mock.mockImplementation(function (value) {
      const current = original.call(this, value);
      if (++checks === 1) return current;
      return change && { ...current, ...change };
    });
    await request(apply, change ? 403 : 401);
    assert.equal(checks, 2);
  }
  assert.equal(method.mock.callCount(), 0);
  assert.deepEqual(snapshot(), before);
});

test('a preview cannot be carried to a different admin session or a different registered target', async t => {
  const { request, tokenStore, runtime, input, to, db, from, snapshot } = await fixture(t);
  const user = runtime(randomUUID(), { kind: 'user', sha256: null });
  for (const file of [from.realPath, user.realPath]) {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, header(), { mode: 0o700 });
  }
  db.prepare("UPDATE runtime_java SET arch=?,binary_arch=?,state='active' WHERE id=?").run(host, host, from.id);
  const plan = await request(input);
  const selected = { ...input, toRuntimeId: user.id };
  const before = snapshot();
  await request(confirmation(selected, plan), 409);
  const token = generateToken();
  tokenStore.staticStore = createTokenStore(token);
  await request(confirmation(input, plan), 409, { token });
  assert.deepEqual(snapshot(), before);
  const updated = await request(selected, 200, { token });
  assert.notEqual(updated.planHash, plan.planHash);
  const applied = await request(confirmation(selected, updated), 200, { token });
  assert.equal(applied.toRuntimeId, user.id);
  assert.notEqual(applied.toRuntimeId, to.id);
});

test('exact route and bounded JSON require a unique ordered selection with an explicit preview or confirmation', async t => {
  const { request, instance, a, b, input, bus } = await fixture(t);
  for (const suffix of ['?force=true', '?', '/', '/restore', '/anything']) {
    await request(input, 400, { path: route + suffix });
  }
  for (const method of ['GET', 'DELETE', 'PUT']) await request(undefined, 405, { method });
  await request(input, 400, { headers: { 'content-type': 'text/plain' } });
  await request(input, 400, { headers: { 'content-encoding': 'gzip' } });
  await request(' '.repeat(4097), 413);
  const ids = [b, a, ...Array.from({ length: 18 }, (_, i) => instance('测试 ' + i))];
  const valid = { ...input, instanceIds: ids };
  for (const body of [[], null, '', 'null', 'not-json', {}, { ...input, extra: true }, { ...input, confirm: undefined },
    { ...input, confirm: 'false' }, { ...input, confirm: true }, { ...input, planHash: 'a'.repeat(64) },
    { ...input, confirm: true, planHash: 'A'.repeat(64) }, { ...input, toRuntimeId: input.fromRuntimeId },
    { ...input, toRuntimeId: ['java'] }, { ...input, fromRuntimeId: '../tmp/PRIVATE' },
    { ...input, fromRuntimeId: 'x'.repeat(257) }, { ...input, instanceIds: a }, { ...input, instanceIds: [] },
    { ...input, instanceIds: [a, a] }, { ...input, instanceIds: [a, null] }, { ...input, instanceIds: ['not-an-id'] },
    { ...input, instanceIds: [...ids, randomUUID()] },
    JSON.stringify(input).replace('{', '{"confirm":true,'),
    JSON.stringify(input).replace('{', '{"instance\\u0049ds":[],')]) {
    await request(body, 400);
  }
  assert.equal(bus.seq, 0);
  const plan = await request(valid);
  assert.deepEqual(plan.items.map(i => i.instanceId), ids);
  assert.equal((await request(confirmation(valid, plan))).applied, true);
  assert.equal(bus.seq, 20);
});

test('source requires a current explicit binding, never historical, process-only, alias or deleted references', async t => {
  const { a, b, db, bind, input, runtime, instances, record, request, from, java, bus } = await fixture(t);
  const other = runtime('other');
  for (const patch of [{ fromRuntimeId: 'unknown' }, { toRuntimeId: 'unknown' }]) {
    assert.equal((await request({ ...input, ...patch }, 404)).error.code, 'JAVA_RUNTIME_NOT_FOUND');
  }
  await request({ ...input, instanceIds: [randomUUID()] }, 404);
  record(a);
  bind(a, other);
  assert.deepEqual(java.instanceReferences(from.id).items.find(i => i.instanceId === a),
    { instanceId: a, name: '甲服', mcVersion: '1.21.4', configured: false, running: true });
  await request(input, 409);
  bind(a, other, from.realPath);
  assert.equal(java.instanceReferences(from.id).items.find(i => i.instanceId === a).configured, true);
  await request(input, 409);
  bind(a);
  instances.updateJavaBinding(a, randomUUID(), 3);
  await request(input, 409);
  bind(a);
  db.prepare('UPDATE instance SET name=? WHERE id=?').run('PRIVATE retired', b);
  instances.setDeleted(b, 4);
  assert.equal((await request(input, 404)).error.code, 'INSTANCE_NOT_FOUND');
  assert.equal(bus.seq, 0);
});

test('rejects unverifiable, mismatched, moved and aliased Java without probing either runtime', async t => {
  const { from, to, db, runtime, input, request, bus } = await fixture(t);
  const candidates = [
    { major: 17 }, { arch: 'unknown' }, { arch: foreign }, { rosetta: true }, { verifiedAtMs: 0 },
    { state: 'deprecated' }, { state: 'staged' }, { state: 'missing' },
  ];
  if (process.platform === 'darwin') candidates.push({ binaryArch: foreign });
  for (const [i, fields] of candidates.entries()) {
    const id = 'target-' + i;
    runtime(id, { ...to, id, ...fields });
    await request({ ...input, toRuntimeId: id }, 409);
  }
  db.prepare('UPDATE runtime_java SET verified_at_ms=NULL WHERE id=?').run(to.id);
  await request(input, 409);
  db.prepare('UPDATE runtime_java SET verified_at_ms=5 WHERE id=?').run(to.id);
  fs.mkdirSync(dirname(from.realPath), { recursive: true });
  fs.symlinkSync(to.realPath, from.realPath);
  await request(input, 409);
  fs.unlinkSync(from.realPath);
  fs.linkSync(to.realPath, from.realPath);
  await request(input, 409);
  fs.unlinkSync(from.realPath);
  fs.chmodSync(to.realPath, 0o600);
  await request(input, 409);
  fs.chmodSync(to.realPath, 0o700);
  if (process.platform === 'darwin') {
    fs.writeFileSync(to.realPath, header(foreign));
    await request(input, 409);
    fs.writeFileSync(to.realPath, '#!/bin/sh\nexit 1\n');
    await request(input, 409);
    fs.writeFileSync(to.realPath, header());
  }
  fs.renameSync(to.realPath, from.realPath);
  await request(input, 409);
  fs.symlinkSync(from.realPath, to.realPath);
  await request(input, 409);
  assert.equal(bus.seq, 0);
});

test('offline compatibility must be known for every member, including the exact managed loader build', async t => {
  const { instance, input, request, a, bus } = await fixture(t);
  for (const fields of [{ mcVersion: '1.20.4' }, { mcVersion: '1.25.0' }, { mcVersion: '1.21.unknown' },
    { core: 'neoforge', mcVersion: '1.21.1', loaderVersion: '21.1.9999' }]) {
    const id = instance('待核对', fields);
    await request({ ...input, instanceIds: [a, id] }, 409);
  }
  assert.equal(bus.seq, 0);
});

test('preview pins ordering, instance/process state, binding identity, registry and launcher even across ABA', async t => {
  const { input, request, from, to, db, a, b, bind, record, snapshot, bus } = await fixture(t);
  async function stale(change) {
    const apply = confirmation(input, await request(input));
    change(apply);
    const before = snapshot();
    assert.match((await request(apply, 409)).error.message, /重新预览/);
    assert.deepEqual(snapshot(), before);
    assert.equal(bus.seq, 0);
  }
  await stale(body => { body.planHash = '0'.repeat(64); });
  await stale(body => { body.instanceIds = [a, b]; });
  await stale(body => { body.instanceIds = [b]; });
  await stale(() => bind(b, from));
  await stale(() => { bind(a, to); bind(a, from); });
  await stale(() => db.prepare('UPDATE instance SET name=? WHERE id=?').run('已更名', a));
  await stale(() => db.prepare('UPDATE instance SET mc_version=? WHERE id=?').run('1.21.3', a));
  await stale(() => record(a));
  await stale(() => db.prepare('UPDATE runtime_java SET version_text=? WHERE id=?').run('21.0.10', to.id));
  await stale(() => {
    fs.writeFileSync(to.realPath + '.new', header(), { mode: 0o700 });
    fs.renameSync(to.realPath + '.new', to.realPath);
  });
  await stale(() => fs.appendFileSync(to.realPath, 'changed'));
  const jvm = join(dirname(dirname(to.realPath)), 'lib', 'server', 'libjvm.dylib');
  fs.mkdirSync(dirname(jvm), { recursive: true });
  await stale(() => fs.writeFileSync(jvm, header()));
  await stale(() => fs.appendFileSync(jvm, 'same architecture, different file'));
  await stale(() => db.prepare('INSERT INTO instance_operation_lock(instance_id,purpose,owner_pid,owner_token,' +
    "operation_id,acquired_at_ms,heartbeat_at_ms,expires_at_ms) VALUES (?, 'start', 999999, 'PRIVATE', 'PRIVATE', 1, 2, 3)").run(b));
  await request(input, 409);
  db.exec('DELETE FROM instance_operation_lock');
  await stale(() => fs.unlinkSync(to.realPath));
});

test('a conflict on the second audit or a file replacement mid-commit rolls back every write and emits no event', async t => {
  const { input, request, db, a, to, snapshot, audit, bus } = await fixture(t);
  const apply = confirmation(input, await request(input));
  const before = snapshot();
  db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON audit_log WHEN NEW.instance_id='" + a +
    "' BEGIN SELECT RAISE(ABORT, 'PRIVATE failure'); END");
  await request(apply, 409);
  db.exec('DROP TRIGGER fail_second');
  assert.deepEqual(snapshot(), before);
  assert.equal(bus.seq, 0);
  const append = audit.append.bind(audit);
  const writing = t.mock.method(audit, 'append', entry => {
    append(entry);
    if (entry.instanceId === a) fs.appendFileSync(to.realPath, 'changed during commit');
  });
  await request(apply, 409);
  assert.equal(writing.mock.callCount(), 2);
  assert.deepEqual(snapshot(), before);
  assert.equal(bus.seq, 0);
  assert.equal(db.isTransaction, false);
});

test('concurrent confirmations of one preview commit exactly once', async t => {
  const { request, input, audit, bus } = await fixture(t);
  const apply = confirmation(input, await request(input));
  const results = await Promise.all([request(apply, [200, 409]), request(apply, [200, 409])]);
  assert.equal(results.filter(result => result.applied === true).length, 1);
  assert.equal(results.filter(result => result.error?.code === 'CONFLICT').length, 1);
  assert.equal(audit.list().length, 2);
  assert.equal(bus.seq, 2);
});
