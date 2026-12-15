import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { generateToken } from '../auth/token.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, JavaBindingRepository, RuntimeRepository } from '../db/repositories.js';
import { JavaService } from '../runtime/java-service.js';
import { createApp } from '../server/app.js';

const endpoint = id => '/runtimes/' + encodeURIComponent(id) + '/references';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'blockisle-runtime-refs-'));
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const javaService = new JavaService({ instances, runtimes, bindings, dataDir });
  const admin = generateToken();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const grant = (scopes, instanceIds) => tokenStore.redeem(tokenStore.createPairingCode({ scopes, instanceIds }));
  const config = loadConfig({ MC001_DATA_DIR: dataDir });
  const { server } = createApp({ config, services: { javaService, instances }, tokenStore, staticDir: dataDir });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  async function request(path, status = 200, token = admin, method = 'GET') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1' + path,
      { method, headers: token ? { authorization: 'Bearer ' + token } : {} });
    const body = await response.json();
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (path !== '/runtimes') assert.doesNotMatch(JSON.stringify(body), /PRIVATE|token|path|launchPlan|pid|argv/i);
    return body;
  }

  // The paths, process snapshots and pre-migration aliases are registry data
  // only. No launcher, server directory or live child is needed.
  function runtime(id = randomUUID(), state = 'active') {
    return runtimes.insert({ id, state, kind: id.startsWith('managed-') ? 'managed' : 'user',
      vendor: 'PRIVATE vendor', version: '21.0.8+9', major: 21, arch: 'arm64',
      absPath: join(dataDir, 'PRIVATE-alias', id, 'java'), realPath: join(dataDir, 'PRIVATE-real', id, 'java'),
      sourceUrl: 'https://example.invalid/PRIVATE', createdAtMs: 1, updatedAtMs: 1 });
  }
  function instance(name, state = 'stopped') {
    const id = randomUUID();
    instances.insert({ id, name, state, core: 'fabric', mcVersion: '1.21.4', rootDir: join(dataDir, 'PRIVATE', id),
      createdAtMs: 1, updatedAtMs: 1 });
    return id;
  }
  function bind(instanceId, runtime, resolvedAbsPath = runtime.realPath) {
    bindings.retireActive(instanceId, 2);
    const binding = bindings.insert({ id: randomUUID(), instanceId, runtimeId: runtime.id, resolvedAbsPath,
      resolvedVendor: runtime.vendor, resolvedVersion: runtime.version, resolvedArch: runtime.arch,
      activatedAtMs: 2, resolvedAtMs: 2, launchPlanJson: '{"argv":["PRIVATE"]}' });
    instances.updateJavaBinding(instanceId, binding.id, 2);
  }
  function record(instanceId, id, path) {
    db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms,bound_runtime_id) ' +
      'VALUES (?,999999,?,?,1,?)').run(instanceId, 'PRIVATE token', path, id);
  }
  return { db, dataDir, instances, javaService, tokenStore, request, grant, runtime, instance, bind, record };
}

test('global read and admin are both required before inspecting runtime IDs, even for a single allowed instance', async t => {
  const { javaService, tokenStore, grant, request, runtime, instance, bind } = await fixture(t);
  const java = runtime('managed-temurin-21.0.8+9-arm64');
  const id = instance('测试服');
  bind(id, java);
  const lookup = t.mock.method(javaService, 'instanceReferences');
  const route = endpoint(java.id);
  await request(route, 401, null);
  const adminOnly = grant(['admin']).token;
  await request('/runtimes', 403, adminOnly);
  await request(route, 403, adminOnly);
  // A legacy or incomplete session without an explicit global scope is not global.
  const verify = t.mock.method(tokenStore, 'verify');
  verify.mock.mockImplementationOnce(() => ({ scopes: ['read', 'admin'] }));
  await request(route, 403);
  verify.mock.restore();
  for (const { token } of [grant(['read']), grant(['read', 'operate']), grant(['read', 'admin'], []),
    grant(['read', 'operate', 'admin'], [id])]) {
    assert.equal(Object.hasOwn(await request('/runtimes', 200, token), 'canViewReferences'), false);
    for (const path of [route, endpoint(randomUUID()), endpoint('PRIVATE/path'), '/runtimes//references']) {
      assert.equal((await request(path, 403, token)).error.code, 'FORBIDDEN');
    }
  }
  assert.equal(lookup.mock.callCount(), 0);
  const session = grant(['read', 'admin']);
  const list = await request('/runtimes', 200, session.token);
  assert.equal(list.canViewReferences, true);
  assert.equal(list.canManage, true);
  assert.equal(list.canDownload, false);
  assert.equal(list.items[0].major, 21);
  assert.equal(list.items[0].activeRefCount, 1);
  assert.equal((await request(route, 200, session.token)).total, 1);
  tokenStore.revoke(session.sessionId);
  await request(route, 401, session.token);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal((await request('/runtimes')).canViewReferences, true);
  assert.deepEqual(await request(route), await request('/runtimes/' + java.id + '/references'));
});

test('unknown IDs, malformed requests and a missing-on-disk registry entry are distinct', async t => {
  const { request, runtime, instance, bind, javaService } = await fixture(t);
  assert.equal((await request(endpoint(randomUUID()), 404)).error.code, 'JAVA_RUNTIME_NOT_FOUND');
  const java = runtime(randomUUID(), 'missing');
  const route = endpoint(java.id);
  for (const path of [route + '?id=PRIVATE', route + '/', endpoint('PRIVATE/path'), endpoint('a%00b'),
    endpoint('a'.repeat(257)), '/runtimes//references', '/runtimes/references']) await request(path, 400);
  for (const method of ['POST', 'PUT', 'DELETE']) await request(route, 405, undefined, method);
  await request('/runtimes//references', 405, undefined, 'DELETE');
  assert.deepEqual(await request(route), { runtimeId: java.id, total: 0, items: [] });
  const instanceId = instance('待换绑');
  bind(instanceId, java);
  assert.deepEqual(await request(route), { runtimeId: java.id, total: 1, items: [
    { instanceId, name: '待换绑', mcVersion: '1.21.4', configured: true, running: false },
  ] });
  javaService.instanceReferences = undefined;
  assert.equal(Object.hasOwn(await request('/runtimes'), 'canViewReferences'), false);
  await request(route, 404);
});

test('rebinding changes only the next launch and the old JVM disappears with its process record', async t => {
  const { db, request, runtime, instance, bind, record } = await fixture(t);
  const old = runtime('managed-old', 'deprecated'), next = runtime();
  const id = instance('同一实例', 'running');
  const row = { instanceId: id, name: '同一实例', mcVersion: '1.21.4' };
  bind(id, old);
  record(id, old.id, old.realPath);
  assert.deepEqual(await request(endpoint(old.id)), { runtimeId: old.id, total: 1,
    items: [{ ...row, configured: true, running: true }] });
  bind(id, next);
  assert.deepEqual((await request(endpoint(old.id))).items, [{ ...row, configured: false, running: true }]);
  assert.deepEqual((await request(endpoint(next.id))).items, [{ ...row, configured: true, running: false }]);
  db.prepare('DELETE FROM instance_process WHERE instance_id = ?').run(id);
  assert.deepEqual(await request(endpoint(old.id)), { runtimeId: old.id, total: 0, items: [] });
  assert.deepEqual((await request(endpoint(next.id))).items, [{ ...row, configured: true, running: false }]);
  const gc = await request('/runtimes/' + old.id + '/delete-preflight');
  assert.equal(gc.allowed, false);
  assert.equal(gc.reason, 'historical_binding');
  assert.equal(gc.refCount, 1);
});

test('ID or either exact path matches independently, without disclosing tombstones or reading files', async t => {
  const { db, dataDir, javaService, request, runtime, instance, bind, record, instances } = await fixture(t);
  const java = runtime(), alias = runtime();
  const a = instance('alpha'), b = instance('Bravo'), c = instance('Charlie', 'unknown'), d = instance('Delta');
  bind(a, alias, java.absPath);
  record(a, null, java.realPath);
  bind(b, alias, java.realPath);
  record(c, null, java.absPath);
  record(d, java.id, '/PRIVATE/alternate');
  const ignored = instance('PRIVATE unrelated', 'running');
  bind(ignored, alias, java.absPath + 'c');
  record(ignored, alias.id, java.realPath + 'c');
  const deleted = instance('PRIVATE deleted');
  bind(deleted, java);
  record(deleted, java.id, java.realPath);
  instances.setDeleted(deleted, 3);
  const files = t.mock.method(javaService.gc, 'paths');
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(await request(endpoint(java.id)), { runtimeId: java.id, total: 4, items: [
    { instanceId: a, name: 'alpha', mcVersion: '1.21.4', configured: true, running: true },
    { instanceId: b, name: 'Bravo', mcVersion: '1.21.4', configured: true, running: false },
    { instanceId: c, name: 'Charlie', mcVersion: '1.21.4', configured: false, running: true },
    { instanceId: d, name: 'Delta', mcVersion: '1.21.4', configured: false, running: true },
  ] });
  assert.deepEqual(javaService.gc.references(java), { refCount: 3, activeRefCount: 3, running: true });
  assert.equal(files.mock.callCount(), 0);
  assert.deepEqual(await readdir(dataDir), []);
});

test('the 100-row cap follows de-duplication and a stable name and ID order', async t => {
  const { request, runtime, instance, bind, record } = await fixture(t);
  const java = runtime();
  const ids = Array.from({ length: 105 }, () => {
    const id = instance('same');
    bind(id, java, '/PRIVATE/old-location');
    record(id, java.id, java.absPath);
    return id;
  });
  const expected = { runtimeId: java.id, total: ids.length, items: ids.sort().slice(0, 100).map(instanceId => ({
    instanceId, name: 'same', mcVersion: '1.21.4', configured: true, running: true,
  })) };
  assert.deepEqual(await request(endpoint(java.id)), expected);
  assert.deepEqual(await request(endpoint(java.id)), expected);
});
