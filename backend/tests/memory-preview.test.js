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
import { InstanceMemory } from '../runtime/instance-memory.js';
import { nativeJavaArch } from '../runtime/java.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { createApp } from '../server/app.js';

const endpoint = '/memory/preview';
const json = instanceIds => JSON.stringify({ instanceIds });

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'memory-preview-'));
  const config = loadConfig({ MC001_DATA_DIR: dataDir });
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const bindings = new JavaBindingRepository(db);
  const sampleHost = t.mock.fn(() => ({ totalMiB: 8192, availableMiB: 5503 }));
  const sampleProcesses = t.mock.fn(() => new Map());
  const memory = new InstanceMemory({ db, sampleHost, sampleProcesses });
  const manager = new ProcessManager({ db, instances, bindings, memory, dataDir });
  const admin = generateToken();
  const tokenStore = new SessionStore({ db, staticToken: admin });
  const grant = (scopes, instanceIds = null) => tokenStore.redeem(tokenStore.createPairingCode({ scopes, instanceIds }));
  const { server } = createApp({ config, services: { instances, processManager: manager }, tokenStore, staticDir: dataDir });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function request({ path = endpoint, method = 'POST', token = admin, body, status = 200,
    type = 'application/json', ...options } = {}) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1' + path, {
      method, body, headers: { 'content-type': type, ...(token && { authorization: 'Bearer ' + token }) }, ...options,
    });
    const payload = await res.json();
    assert.equal(res.status, status, JSON.stringify(payload));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(JSON.stringify(payload), /PRIVATE|rootDir|resolvedAbsPath|\bpid\b|rssBytes/i);
    return payload;
  }
  const java = join(dataDir, 'PRIVATE-JAVA');
  const runtime = new RuntimeRepository(db).insert({ id: randomUUID(), kind: 'user', vendor: 'fixture',
    version: '25.0.1', major: 25, arch: nativeJavaArch(), absPath: java, realPath: java, createdAtMs: 1, updatedAtMs: 1 });
  function add({ core = 'forge', state = 'stopped', bound = true } = {}) {
    const id = randomUUID();
    instances.insert({ id, name: 'PRIVATE-' + id, state, core, mcVersion: '26.3', rootDir: join(dataDir, id),
      createdAtMs: 1, updatedAtMs: 1 });
    if (bound) {
      const binding = bindings.insert({ id: randomUUID(), instanceId: id, runtimeId: runtime.id, resolvedAbsPath: java,
        resolvedVendor: runtime.vendor, resolvedVersion: runtime.version, resolvedArch: runtime.arch, resolvedAtMs: 1, activatedAtMs: 1 });
      db.prepare('UPDATE instance SET java_binding_id=? WHERE id=?').run(binding.id, id);
    }
    return id;
  }
  return { add, request, grant, admin, db, memory, tokenStore, manager, dataDir, sampleHost, sampleProcesses };
}

test('memory preview requires global read and admin, withholds capability and rechecks after sampling', async t => {
  const { add, grant, request, tokenStore, manager, admin, sampleHost } = await fixture(t);
  const id = add();
  const body = json([id]);
  const capability = async token => (await request({ path: '/meta', method: 'GET', token })).capabilities.memoryPreview;
  assert.equal(await capability(admin), true);
  await request({ body, token: null, status: 401 });
  await request({ body, token: grant(['admin']).token, status: 403 });
  for (const { token } of [grant(['read', 'operate']), grant(['read', 'admin'], [id]), grant(['read', 'admin'], [])]) {
    assert.equal(await capability(token), undefined);
    await request({ body, token, status: 403 });
    const hidden = randomUUID();
    const response = await request({ body: json([hidden]), token, status: 403 });
    assert.ok(!JSON.stringify(response).includes(hidden));
  }
  const remote = grant(['read', 'admin']);
  assert.equal(await capability(remote.token), true);
  assert.equal(sampleHost.mock.callCount(), 0);
  await request({ body, token: remote.token });
  sampleHost.mock.mockImplementationOnce(() => {
    tokenStore.revoke(remote.sessionId);
    return { totalMiB: 8192, availableMiB: 5503 };
  });
  const denied = await request({ body, token: remote.token, status: 401 });
  assert.ok(!Object.hasOwn(denied, 'budget'));
  manager.bindings = null;
  assert.equal(await capability(admin), undefined);
  await request({ body, status: 501 });
  assert.equal(sampleHost.mock.callCount(), 2);
});

test('request bounds, unknown and deleted instances fail before sampling, up to sixteen IDs retain order', async t => {
  const { add, request, db, sampleHost } = await fixture(t);
  const ids = Array.from({ length: 16 }, () => add({ bound: false }));
  const id = ids[0];
  const valid = json(ids);
  await request({ method: 'GET', status: 405 });
  await request({ path: endpoint + '?availableMiB=100000', body: valid, status: 400 });
  await request({ type: 'application/jsonx', body: valid, status: 400 });
  for (const body of ['', 'null', '[]', '{}', '{', json(id), json([]), json([id, id]), json([id, null]),
    json([1]), json([[id]]), json(['../PRIVATE']), json(['A'.repeat(8) + id.slice(8)]), json([...ids, randomUUID()]),
    JSON.stringify({ instanceIds: ids, load: 4 }), JSON.stringify({ instanceIds: ids, availableMiB: 1 })]) {
    await request({ body, status: 400 });
  }
  const oversized = valid.padEnd(2049);
  await request({ body: oversized, status: 413 });
  async function* chunks() { yield valid; yield ' '.repeat(2049); }
  await request({ body: chunks(), duplex: 'half', status: 413 });
  const stale = add();
  db.prepare('UPDATE instance SET deleted_at_ms=2 WHERE id=?').run(stale);
  for (const missing of [stale, randomUUID()]) {
    const { error } = await request({ body: json([id, missing]), status: 404 });
    assert.equal(error.code, 'INSTANCE_NOT_FOUND');
  }
  assert.equal(sampleHost.mock.callCount(), 0);
  const result = await request({ body: valid.padEnd(2048) });
  assert.equal(sampleHost.mock.callCount(), 1);
  assert.deepEqual(result.items.map(row => row.instanceId), ids);
  assert.ok(result.items.every(row => row.status === 'java-binding'));
  assert.deepEqual(result.balanced, { count: 0, minimumRequiredMiB: 0, shortfallMiB: 0, remainingMiB: null, items: [] });
});

test('single read-only sample skips unavailable instances, never reconciles locks or mutates settings', async t => {
  const { add, request, manager, db, memory, dataDir, sampleHost, sampleProcesses } = await fixture(t);
  const first = add();
  const second = add({ core: 'neoforge' });
  const unbound = add({ bound: false });
  memory.set(unbound, { mode: 'manual', initialMiB: 256, maxMiB: 4096 });
  const occupied = ['starting', 'running', 'stopping', 'crashed', 'restoring'].map(state => add({ state }));
  const child = add(), lock = add(), starting = add();
  manager.children.set(child, {});
  db.prepare('INSERT INTO instance_lock(instance_id, owner_pid) VALUES (?, ?)').run(lock, process.pid);
  db.prepare(`INSERT INTO instance_operation_lock(instance_id, purpose, owner_pid, owner_token, operation_id,
    acquired_at_ms, heartbeat_at_ms, expires_at_ms) VALUES (?, 'start', ?, 'PRIVATE', 'PRIVATE', 1, 1, 2)`).run(starting, process.pid);
  occupied.push(child, lock, starting);
  const body = json([first, unbound, ...occupied, second]);
  db.exec('PRAGMA query_only=ON');
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const result = await request({ body });
  assert.ok(Number.isSafeInteger(result.sampledAtMs));
  assert.equal(sampleHost.mock.callCount(), 1);
  assert.equal(sampleProcesses.mock.callCount(), 1);
  assert.deepEqual(result.budget, { budgetMiB: 4479, systemReserveMiB: 1229, otherCommittedMiB: 0 });
  assert.deepEqual(result.items[0], { instanceId: first, status: 'fits', mode: 'auto', initialMiB: 768, maxMiB: 1536,
    nativeMiB: 704, requestedMiB: 2240, minimumRequiredMiB: 2240, shortfallMiB: 0, budgetMiB: 4479, remainingMiB: 2239 });
  for (const row of result.items.slice(1, -1)) {
    const skipped = row.instanceId === unbound;
    assert.deepEqual(row, { instanceId: row.instanceId, mode: skipped ? 'manual' : 'auto',
      status: skipped ? 'java-binding' : 'not-stopped', budgetMiB: 2239, remainingMiB: 2239,
      initialMiB: null, maxMiB: null, nativeMiB: null, requestedMiB: null, minimumRequiredMiB: null, shortfallMiB: null });
  }
  assert.equal(result.items.at(-1).shortfallMiB, 1);
  assert.equal(result.remainingMiB, 2239);
  assert.deepEqual(result.balanced, { count: 2, minimumRequiredMiB: 4480, shortfallMiB: 1, remainingMiB: null, items: [] });
  sampleHost.mock.mockImplementationOnce(() => ({ totalMiB: 8192, availableMiB: 5504 }));
  const fresh = await request({ body });
  assert.deepEqual(fresh.balanced.items.map(item => item.instanceId), [first, second]);
  assert.equal(fresh.remainingMiB, 0);
  assert.equal(changes(), before);
  assert.deepEqual([...manager.children.keys()], [child]);
  assert.deepEqual(await readdir(dataDir), []);
});
