import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createTokenStore, generateToken } from '../auth/token.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, JavaBindingRepository, RuntimeRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { InstanceMemory } from '../runtime/instance-memory.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { createApp } from '../server/app.js';

test('memory GET and PUT share admission math, instance ACLs and the current sampling window', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'memory-api-'));
  const config = loadConfig({ MC001_DATA_DIR: dataDir });
  const db = openDatabase(config.dbFile, fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  t.after(async () => {
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const instances = new InstanceRepository(db);
  const bindings = new JavaBindingRepository(db);
  const add = name => instances.insert({ id: randomUUID(), name, state: 'stopped', core: 'neoforge',
    mcVersion: '26.3', rootDir: join(dataDir, name), createdAtMs: 1, updatedAtMs: 1 });
  const a = add('local-a');
  const b = add('private-b');
  let availableMiB = 2239 + 1024;
  const sampleHost = t.mock.fn(() => ({ totalMiB: 8192, availableMiB }));
  const memory = new InstanceMemory({ db, sampleHost, sampleProcesses: () => new Map() });
  const processManager = new ProcessManager({ db, instances, bindings, memory, dataDir, locks: new InstanceLocks({ db }) });
  const reader = generateToken(), operator = generateToken();
  const tokenStore = createTokenStore([
    { token: reader, scopes: ['read'], instanceIds: [a.id] },
    { token: operator, scopes: ['read', 'operate'], instanceIds: [a.id] },
  ]);
  const { server } = createApp({ config, tokenStore, services: { instances, processManager } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function request(id, token, input, status = 200) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/instances/' + id + '/memory', {
      method: input ? 'PUT' : 'GET', body: JSON.stringify(input),
      headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
    });
    const body = await response.json();
    assert.equal(response.status, status);
    if (status !== 200) assert.ok(!Object.hasOwn(body, 'capacity'));
    return body;
  }

  const auto = { mode: 'auto' };
  await request(a.id, null, undefined, 401);
  await request(b.id, reader, undefined, 403);
  await request(b.id, operator, auto, 403);
  await request(a.id, reader, auto, 403);
  assert.equal(sampleHost.mock.callCount(), 0);
  const unbound = await request(a.id, reader);
  assert.equal(unbound.blocked, 'java-binding');
  assert.equal(unbound.capacity, null);

  const javaPath = join(dataDir, 'synthetic-java');
  const runtime = new RuntimeRepository(db).insert({ id: randomUUID(), kind: 'user', vendor: 'fixture',
    version: '25.0.1', major: 25, arch: 'arm64', absPath: javaPath, realPath: javaPath, createdAtMs: 1, updatedAtMs: 1 });
  const binding = bindings.insert({ id: randomUUID(), instanceId: a.id, runtimeId: runtime.id, resolvedAbsPath: javaPath,
    resolvedVendor: runtime.vendor, resolvedVersion: runtime.version, resolvedArch: runtime.arch, resolvedAtMs: 1, activatedAtMs: 1 });
  db.prepare('UPDATE instance SET java_binding_id=? WHERE id=?').run(binding.id, a.id);
  const blocked = await request(a.id, reader);
  assert.equal(sampleHost.mock.callCount(), 2);
  assert.equal(blocked.editable, false);
  assert.equal(blocked.blocked, 'insufficient-memory');
  assert.equal(blocked.next, null);
  assert.equal(blocked.recommendation, null);
  assert.equal(blocked.budget.budgetMiB, 2239);
  assert.deepEqual(blocked.capacity, {
    minimumHeapMiB: 1536, preferredHeapMiB: 4096, baseNativeMiB: 512,
    maxFittingHeapMiB: 1535, minimumRequiredMiB: 2240, requestedMiB: 2240, shortfallMiB: 1,
  });
  assert.ok(!JSON.stringify(blocked).includes(dataDir) && !JSON.stringify(blocked).includes(b.id));
  assert.throws(() => memory.reserve(a, binding), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });

  // Below the automatic minimum, an explicitly chosen legal heap can still fit.
  const manual = { mode: 'manual', initialMiB: 128, maxMiB: 1535 };
  const fitted = await request(a.id, operator, manual);
  assert.equal(fitted.editable, true);
  assert.equal(fitted.capacity.requestedMiB, 2239);
  assert.equal(fitted.capacity.shortfallMiB, 0);
  assert.equal(fitted.next.maxMiB, 1535);
  const heap = memory.reserve(a, binding);
  assert.deepEqual(heap, fitted.next);
  memory.release(a.id, heap);

  // A later settings write must not change the heap already in use.
  db.prepare("UPDATE instance SET state='running' WHERE id=?").run(a.id);
  db.prepare(`INSERT INTO instance_process (instance_id, pid, start_token, bound_java_path, started_at_ms,
    proc_start_text, heap_mode, initial_heap_mib, max_heap_mib, native_reserve_mib)
    VALUES (?, 42, 'synthetic', ?, 1, 'same-process', 'manual', 128, 1535, ?)`).run(a.id, javaPath, heap.nativeMiB);
  const rssBytes = 320 * 1024 ** 2;
  memory.sampleProcesses = () => new Map([[42, { start: 'same-process', rssBytes }]]);
  availableMiB = 2241 + 1024 - 320;
  const larger = { ...manual, maxMiB: 1537 };
  const saved = await request(a.id, operator, larger);
  assert.equal(saved.budget.budgetMiB, 2241);
  assert.deepEqual(saved.running, { ...manual, rssBytes });
  assert.equal(saved.recommendation.maxMiB, 1536);
  assert.equal(saved.next, null);
  assert.equal(saved.capacity.maxFittingHeapMiB, 1536);
  assert.equal(saved.capacity.requestedMiB, 2242);
  assert.equal(saved.capacity.shortfallMiB, 1);
  await request(a.id, reader, auto, 403);
  await request(a.id, operator, { ...larger, capacity: saved.capacity }, 400);
  availableMiB++;
  const refreshed = await request(a.id, reader);
  assert.deepEqual(refreshed.setting, larger);
  assert.equal(refreshed.capacity.shortfallMiB, 0);
  assert.equal(refreshed.next.maxMiB, 1537);
  const restored = await request(a.id, operator, auto);
  assert.deepEqual(restored.running, saved.running);
  assert.equal(restored.next.maxMiB, 1536);
  assert.equal(restored.capacity.requestedMiB, 2240);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM instance_memory_settings').get().count, 0);
});
