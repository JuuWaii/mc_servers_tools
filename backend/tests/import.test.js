import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { acquireInstanceLock } from '../runtime/isolation.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
let ctx;

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-import-test-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir, bindings });
  ctx = { dir, db, instances, instanceService };
});

after(() => {
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('beginImport inserts installing instance without rootDir and holds lock', () => {
  const { instance, rootDir, lock } = ctx.instanceService.beginImport({
    name: '导入服',
    mcVersion: '1.21.4',
    core: 'paper',
    port: 32101,
    planId: 'plan-1',
  });
  assert.equal(instance.state, 'installing');
  assert.equal(fs.existsSync(rootDir), false, 'no root skeleton before rename');
  assert.equal(lock.instanceId, instance.id);
  const lockRow = ctx.db.prepare('SELECT owner_pid FROM instance_lock WHERE instance_id = ?').get(instance.id);
  assert.equal(lockRow.owner_pid, process.pid);
  assert.throws(
    () => acquireInstanceLock(ctx.db, instance.id, { pid: 999 }),
    (e) => e.code === 'INSTANCE_LOCKED',
  );
});

test('finalizeImport requires an existing root and releases the lock', () => {
  const { instance, rootDir } = ctx.instanceService.beginImport({
    name: '导入服2',
    mcVersion: '1.21.4',
    core: 'paper',
    port: 32102,
  });
  assert.throws(() => ctx.instanceService.finalizeImport(instance.id), (e) => e.code === 'CONFLICT');
  fs.mkdirSync(rootDir, { recursive: true });
  const finalized = ctx.instanceService.finalizeImport(instance.id, { state: 'ready' });
  assert.equal(finalized.state, 'stopped');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id = ?').get(instance.id).c, 0);
});

test('failImport leaves instance non-startable and keeps journal', () => {
  const { instance, rootDir } = ctx.instanceService.beginImport({
    name: '导入失败',
    mcVersion: '1.21.4',
    core: 'paper',
    port: 32103,
  });
  fs.mkdirSync(rootDir, { recursive: true });
  const journal = path.join(ctx.dir, 'journal', 'op-1.jsonl');
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, '{"step":"test"}\n');
  const result = ctx.instanceService.failImport(instance.id, { error: 'disk full', journalPath: journal });
  assert.equal(result.state, 'unknown');
  assert.equal(fs.existsSync(journal), true, 'journal must be kept');
  assert.equal(ctx.db.prepare('SELECT state FROM instance WHERE id = ?').get(instance.id).state, 'unknown');
  assert.equal(ctx.db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id = ?').get(instance.id).c, 0);
});
