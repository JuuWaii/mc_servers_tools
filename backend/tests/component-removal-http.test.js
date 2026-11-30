import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { assertComponentJournalClear, clearPendingRemoval, writePendingRemoval } from '../components/crash-journal.mjs';
import { installComponent, removeComponent } from '../components/install.mjs';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { createApp } from '../server/app.js';

const indexPath = (root) => join(root, '.mc-components', 'index.json');

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mc001-component-removal-'));
  const a = randomUUID();
  const b = randomUUID();
  const instances = new Map([a, b].map((id) => [id, { id, state: 'stopped', isolation: { rootDir: join(dataDir, 'instances', id) } }]));
  const rootA = instances.get(a).isolation.rootDir;
  const rootB = instances.get(b).isolation.rootDir;
  let db;
  let server;
  t.after(async () => {
    try {
      if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    } finally {
      try { db?.close(); }
      finally { await rm(dataDir, { recursive: true, force: true }); }
    }
  });
  const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
  db = openDatabase(join(dataDir, 'test.sqlite'), migrations);
  const repo = new InstanceRepository(db);
  const locks = new InstanceLocks({ db });
  const now = Date.now();
  for (const [i, instance] of [instances.get(a), instances.get(b)].entries()) {
    const rootDir = instance.isolation.rootDir;
    await mkdir(rootDir, { recursive: true });
    repo.insert({ id: instance.id, name: `fixture ${i}`, rootDir, mcVersion: '1.21.4', core: 'paper',
      state: 'stopped', port: 37000 + i, createdAtMs: now, updatedAtMs: now });
  }
  const services = {
    instances: repo,
    instanceService: { getOrThrow: (id) => instances.get(id) },
    instanceLocks: locks,
  };
  const tokenStore = {
    verify(header) {
      if (header === 'Bearer a') return { actor: 'a', scopes: ['read', 'operate'], instanceIds: [a] };
      if (header === 'Bearer reader') return { actor: 'reader', scopes: ['read'], instanceIds: [a] };
      return null;
    },
  };
  ({ server } = createApp({ config: { port: 0, dataDir, limits: { maxBodyBytes: 8192 } }, services, tokenStore }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1/instances`;
  async function request(instanceId, { action, id, body, token = 'a' } = {}) {
    const path = action ? `/${action === 'remove' ? encodeURIComponent(id) : id}/${action}` : '';
    const res = await fetch(`${base}/${instanceId}/components${path}`, {
      method: action ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  }
  async function install(root, version, enable = true) {
    const payload = Buffer.from(`synthetic component ${version}\n`);
    const fileName = `example-v${version}.jar`;
    const sourcePath = join(dataDir, fileName);
    await writeFile(sourcePath, payload);
    const record = await installComponent({
      instanceRoot: root, kind: 'plugin', sourcePath, fileName, enable,
      sha256: createHash('sha256').update(payload).digest('hex'), size: payload.length,
      component: { source: 'local', project: { id: 'example' }, version: String(version) },
    });
    return { record, payload };
  }
  return { dataDir, instances, locks, request, install, a, b, rootA, rootB };
}

test('confirmed HTTP removal archives bytes and history, enforces stopped scope and leaves the other instance intact', async (t) => {
  const { dataDir, instances, locks, request, install, a, b, rootA, rootB } = await fixture(t);
  const old = await install(rootA, 1);
  const latest = await install(rootA, 2, false);
  const peer = await install(rootB, 1);
  const peerIndex = await readFile(indexPath(rootB));
  const [component] = (await request(a)).json.components;
  const removal = { action: 'remove', id: component.id, body: { confirm: true, confirmRevision: component.removalRevision } };
  assert.equal((await request(a, { ...removal, body: {} })).json.error.code, 'COMPONENT_REMOVAL_CONFIRMATION_REQUIRED');
  assert.equal((await request(a, { ...removal, body: { ...removal.body, confirmRevision: 'a'.repeat(64) } })).json.error.code, 'COMPONENT_STATE_DRIFT');
  assert.equal((await request(a, { ...removal, token: 'reader' })).status, 403);
  assert.equal((await request(b, removal)).json.error.code, 'INSTANCE_FORBIDDEN');
  instances.get(a).state = 'running';
  assert.equal((await request(a, removal)).json.error.code, 'INSTANCE_MUST_BE_STOPPED');
  instances.get(a).state = 'stopped';
  await locks.withLock(a, { purpose: 'config-write' }, async () => {
    assert.equal((await request(a, removal)).json.error.code, 'INSTANCE_BUSY');
  });
  const deployed = join(rootA, latest.record.path);
  const drifted = Buffer.alloc(latest.payload.length, 'x');
  await writeFile(deployed, drifted);
  assert.equal((await request(a, removal)).json.error.code, 'COMPONENT_STATE_DRIFT');
  assert.deepEqual(await readFile(deployed), drifted);
  assert.equal((await assertComponentJournalClear({ dataDir, instanceId: a })).ok, true);
  await writeFile(deployed, latest.payload);

  const response = await request(a, removal);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.componentId, component.id);
  assert.equal(response.json.backupPreserved, true);
  await assert.rejects(stat(join(rootA, latest.record.path)), { code: 'ENOENT' });
  const index = JSON.parse(await readFile(indexPath(rootA), 'utf8'));
  assert.deepEqual(index.components, {});
  const [archived] = Object.values(index.removedComponents);
  assert.deepEqual(archived.component, latest.record);
  assert.deepEqual(await readFile(join(rootA, archived.backupPath)), latest.payload);
  assert.deepEqual(await readFile(join(rootA, latest.record.history.at(-1).backupPath)), old.payload);
  assert.deepEqual((await request(a)).json.components, []);
  assert.deepEqual(await request(a, removal), response);
  assert.deepEqual(JSON.parse(await readFile(indexPath(rootA), 'utf8')), index);
  assert.equal((await assertComponentJournalClear({ dataDir, instanceId: a })).ok, true);
  assert.deepEqual(await readFile(indexPath(rootB)), peerIndex);
  assert.deepEqual(await readFile(join(rootB, peer.record.path)), peer.payload);
});

for (const failure of ['index write', 'marker cleanup']) {
  test(`retry through HTTP recovers after ${failure} fails`, async (t) => {
    const { dataDir, locks, request, install, a, rootA } = await fixture(t);
    const { record, payload } = await install(rootA, 1);
    const [component] = (await request(a)).json.components;
    const context = { dataDir, instanceId: a };
    const failWrite = async () => { throw new Error(`injected ${failure} failure`); };
    await assert.rejects(locks.withLock(a, { purpose: 'config-write' }, () => removeComponent({
      instanceRoot: rootA, instanceId: a, id: record.id, confirmRevision: component.removalRevision,
      persist: (marker) => writePendingRemoval({ ...context, record: marker }),
      clear: failure === 'marker cleanup' ? failWrite : () => clearPendingRemoval(context),
      writeIndexImpl: failure === 'index write' ? failWrite : undefined,
    })), new RegExp(`injected ${failure} failure`));
    await assert.rejects(stat(join(rootA, record.path)), { code: 'ENOENT' });
    const indexAtFailure = JSON.parse(await readFile(indexPath(rootA), 'utf8'));
    assert.equal(Object.hasOwn(indexAtFailure.components, record.id), failure === 'index write');
    await assert.rejects(assertComponentJournalClear(context), { code: 'COMPONENT_JOURNAL_INCOMPLETE' });
    assert.equal((await request(a, { action: 'enable', id: record.id })).status, 409);
    const [pending] = (await request(a)).json.components;
    assert.equal(pending.removalPending, true);
    assert.equal(pending.removalRevision, component.removalRevision);

    const resumed = await request(a, { action: 'remove', id: record.id, body: { confirm: true, confirmRevision: pending.removalRevision } });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    const index = JSON.parse(await readFile(indexPath(rootA), 'utf8'));
    const archives = Object.values(index.removedComponents);
    assert.equal(archives.length, 1);
    assert.deepEqual(archives[0].component, record);
    assert.deepEqual(await readFile(join(rootA, archives[0].backupPath)), payload);
    assert.deepEqual((await request(a)).json.components, []);
    assert.equal((await assertComponentJournalClear(context)).ok, true);
    await assert.rejects(stat(join(dataDir, 'components-journal', a, 'pending-removal.json')), { code: 'ENOENT' });
  });
}
