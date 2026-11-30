import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { createApp } from '../server/app.js';
import { InstanceService } from '../runtime/instance-service.js';
import { SchedulerService } from '../runtime/scheduler.js';
import { OperationService } from '../runtime/operations.js';
import { uuidv7 } from '../core/ids.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const ADMIN = 'e1'.repeat(32);
const SCOPED = 'e2'.repeat(32);
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const SCOPED_AUTH = { authorization: `Bearer ${SCOPED}`, 'content-type': 'application/json' };
let ctx;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-idor-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbFile: path.join(dir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dir, 'runtime', 'session-token'),
    token: ADMIN,
    version: 'test',
    backupsEnabled: false,
    limits: {
      maxBodyBytes: 65536,
      eventBufferSize: 100,
      heartbeatMs: 60000,
      requestTimeoutMs: 10000,
      headersTimeoutMs: 5000,
      keepAliveTimeoutMs: 1000,
      sseMaxPerSession: 2,
      sseMaxGlobal: 8,
      sseMaxPending: 10,
      authFailuresPerMinute: 100,
    },
  };
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const runtimes = new RuntimeRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  const scheduler = new SchedulerService({ db, instances, processManager: null, audit, bus, storageProvider: async () => null });
  const operations = new OperationService({ db, bus, audit });
  const sessions = new Map([
    [ADMIN, { actor: 'admin', scopes: ['read', 'operate', 'admin'], instanceIds: null }],
    [SCOPED, { actor: 'scoped-a', scopes: ['read', 'operate'], instanceIds: [] }],
  ]);
  const tokenStore = {
    verify(h) {
      if (typeof h !== 'string' || !h.startsWith('Bearer ')) return null;
      return sessions.get(h.slice(7).trim()) ?? null;
    },
    hasScope(session, scope) {
      return session.scopes.includes(scope);
    },
  };
  const app = createApp({
    config,
    bus,
    services: { instances, audit, runtimes, bindings, instanceService, scheduler, operations },
    tokenStore,
    logger: { error() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const create = async (name, port) =>
    (await fetch(`${base}/api/v1/instances`, {
      method: 'POST',
      headers: ADMIN_AUTH,
      body: JSON.stringify({ name, mcVersion: '1.21.4', core: 'paper', port }),
    }).then((r) => r.json())).instance.id;
  const idA = await create('A', 39301);
  const idB = await create('B', 39302);
  sessions.get(SCOPED).instanceIds = [idA];
  ctx = { dir, db, app, base, operations, idA, idB };
});

after(async () => {
  await new Promise((resolve) => ctx.app.server.close(resolve));
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function json(res) {
  return { status: res.status, body: await res.json() };
}

test('scoped A cannot PATCH/DELETE a schedule owned by B via its own URL prefix', async () => {
  const created = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.idB}/schedules`, {
      method: 'POST',
      headers: ADMIN_AUTH,
      body: JSON.stringify({ kind: 'save', rrule: 'FREQ=MINUTELY;INTERVAL=1' }),
    }),
  );
  assert.equal(created.status, 201);
  const scheduleId = created.body.schedule.id;

  const listB = await fetch(`${ctx.base}/api/v1/instances/${ctx.idB}/schedules`, { headers: SCOPED_AUTH });
  assert.equal(listB.status, 403);

  const patch = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.idA}/schedules/${scheduleId}`, {
      method: 'PATCH',
      headers: SCOPED_AUTH,
      body: JSON.stringify({ enabled: false }),
    }),
  );
  assert.equal(patch.status, 404);

  const del = await json(
    await fetch(`${ctx.base}/api/v1/instances/${ctx.idA}/schedules/${scheduleId}`, { method: 'DELETE', headers: SCOPED_AUTH }),
  );
  assert.equal(del.status, 404);
  const stillThere = ctx.db.prepare('SELECT enabled FROM instance_schedule WHERE id = ?').get(scheduleId);
  assert.equal(stillThere.enabled, 1, 'B schedule must not be disabled/deleted');
});

test('scoped A cannot read or cancel operations whose real instance is B', async () => {
  const now = Date.now();
  const opB = uuidv7(now);
  ctx.db
    .prepare("INSERT INTO operation (id, kind, instance_id, state, cancellable, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?)")
    .run(opB, 'test.opB', ctx.idB, 'running', 1, now, now);

  const readB = await json(await fetch(`${ctx.base}/api/v1/operations/${opB}`, { headers: SCOPED_AUTH }));
  assert.equal(readB.status, 403);
  const cancelB = await json(await fetch(`${ctx.base}/api/v1/operations/${opB}/cancel`, { method: 'POST', headers: SCOPED_AUTH }));
  assert.equal(cancelB.status, 403);

  const adminRead = await json(await fetch(`${ctx.base}/api/v1/operations/${opB}`, { headers: ADMIN_AUTH }));
  assert.equal(adminRead.status, 200);

  const opGlobal = uuidv7(now);
  ctx.db
    .prepare("INSERT INTO operation (id, kind, instance_id, state, cancellable, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?)")
    .run(opGlobal, 'runtime.install', null, 'running', 1, now, now);
  const scopedGlobal = await json(await fetch(`${ctx.base}/api/v1/operations/${opGlobal}`, { headers: SCOPED_AUTH }));
  assert.equal(scopedGlobal.status, 403, 'global operation requires admin');
  const adminGlobal = await json(await fetch(`${ctx.base}/api/v1/operations/${opGlobal}`, { headers: ADMIN_AUTH }));
  assert.equal(adminGlobal.status, 200);
});


test('migration/restore operations also enforce real instance ACL', async () => {
  const now = Date.now();
  for (const kind of ['migration.prepare', 'backup.restore', 'storage.snapshot.create']) {
    const opId = uuidv7(now + kind.length);
    ctx.db
      .prepare('INSERT INTO operation (id, kind, instance_id, state, cancellable, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?)')
      .run(opId, kind, ctx.idB, 'running', 1, now, now);
    const scopedRead = await fetch(`${ctx.base}/api/v1/operations/${opId}`, { headers: SCOPED_AUTH });
    assert.equal(scopedRead.status, 403, `${kind} read by scoped A`);
    const scopedCancel = await fetch(`${ctx.base}/api/v1/operations/${opId}/cancel`, { method: 'POST', headers: SCOPED_AUTH });
    assert.equal(scopedCancel.status, 403, `${kind} cancel by scoped A`);
    const adminRead = await fetch(`${ctx.base}/api/v1/operations/${opId}`, { headers: ADMIN_AUTH });
    assert.equal(adminRead.status, 200, `${kind} admin read`);
  }
});
