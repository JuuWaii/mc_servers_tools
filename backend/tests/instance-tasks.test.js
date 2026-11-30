import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createTokenStore } from '../auth/token.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

test('instance task HTTP scopes both keys and paginates real persisted operation rows', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-instance-task-api-'));
  const db = openDatabase(path.join(dir, 'test.sqlite'), fileURLToPath(new URL('../db/migrations', import.meta.url)));
  const bus = new EventBus();
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const operations = new OperationService({ db, bus, audit });
  const a = instanceService.create({ name: 'Task A', core: 'vanilla', mcVersion: '1.21.4' });
  const b = instanceService.create({ name: 'Task B', core: 'vanilla', mcVersion: '1.21.4' });
  const authorized = 'a'.repeat(40);
  const unrelated = 'b'.repeat(40);
  const tokenStore = createTokenStore([
    { token: authorized, scopes: ['read'], instanceIds: [a.id] },
    { token: unrelated, scopes: ['read'], instanceIds: [b.id] },
  ]);
  const { server } = createApp({
    bus, config: { limits: { maxBodyBytes: 4096 }, host: '127.0.0.1', port: 0 },
    services: { instances, instanceService, operations }, tokenStore, logger: { error() {} },
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const older = operations.create({ kind: 'components.install', instanceId: a.id });
  const failed = operations.create({ kind: 'runtime.provision', instanceId: a.id });
  const peer = operations.create({ kind: 'storage.restore', instanceId: b.id });
  const global = operations.create({ kind: 'runtime.install' });
  db.prepare('UPDATE operation SET created_at_ms=?, state=? WHERE id=?').run(1, 'succeeded', older.id);
  db.prepare(`UPDATE operation SET created_at_ms=?, state='failed', progress_json=?, error_json=? WHERE id=?`)
    .run(2, JSON.stringify({ phase: 'download', done: 2, bytes: 2, total: 4, archive: '/owner/private.zip' }),
      JSON.stringify({ code: 'CHECKSUM_MISMATCH', message: 'credential and local paths are private' }), failed.id);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const prefix = `http://127.0.0.1:${server.address().port}/api/v1/instances`;

  async function request(suffix, token = authorized) {
    const response = await fetch(`${prefix}/${suffix}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() };
  }

  const scoped = `${a.id}/operations`;
  const firstPage = await request(`${scoped}?limit=1`);
  assert.equal(firstPage.status, 200);
  assert.deepEqual(firstPage.body.items.map(item => item.id), [failed.id]);
  const [item] = firstPage.body.items;
  assert.equal(item.instanceId, a.id);
  assert.deepEqual(item.progress, { done: 2, total: 4 });
  assert.deepEqual(item.transfer, { bytes: 2, totalBytes: 4 });
  assert.equal(item.errorCode, 'CHECKSUM_MISMATCH');
  assert.doesNotMatch(JSON.stringify(firstPage.body), /private|credential/);
  assert.equal(typeof firstPage.body.nextCursor, 'string');
  const secondPage = await request(`${scoped}?limit=1&cursor=${firstPage.body.nextCursor}`);
  assert.deepEqual(secondPage.body.items.map(entry => entry.id), [older.id]);
  assert.equal(secondPage.body.nextCursor, null);
  assert.deepEqual((await request(`${scoped}?state=succeeded`)).body.items.map(entry => entry.id), [older.id]);
  assert.equal((await request(`${scoped}?limit=51`)).status, 400);
  assert.equal((await request(`${scoped}?cursor=invalid`)).status, 400);
  assert.equal((await request(`${scoped}?state=invalid`)).status, 400);
  assert.deepEqual((await request(`${scoped}/${failed.id}`)).body.operation, item);
  assert.equal((await request(`${scoped}/${peer.id}`)).status, 404);
  assert.equal((await request(`${scoped}/${global.id}`)).status, 404);
  assert.equal((await request(scoped, unrelated)).status, 403);
  assert.equal((await request(`${b.id}/operations`)).status, 403);
  assert.equal((await request(`${b.id}/operations/${failed.id}`, unrelated)).status, 404);
});
