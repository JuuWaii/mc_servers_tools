import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-locks-'));
const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const locks = new InstanceLocks({ db });
const A = '01a00000-0000-7000-8000-000000000001';
const B = '01a00000-0000-7000-8000-000000000002';

test('operation lock is one authoritative row: acquire/release, conflict details, two instances independent', async () => {
  const a = await locks.acquire(A, { purpose: 'start', operationId: 'op-a' });
  assert.equal(locks.inspect(A).purpose, 'start');
  await assert.rejects(
    () => locks.acquire(A, { purpose: 'storage-write', waitMs: 0 }),
    (e) => e.code === 'INSTANCE_BUSY' && e.details.holderPurpose === 'start' && e.details.holderOperationId === 'op-a',
  );
  const b = await locks.acquire(B, { purpose: 'config-write' });
  assert.equal(locks.inspect(B).purpose, 'config-write');
  assert.deepEqual(await a.release(), { released: true });
  assert.equal(locks.inspect(A), null);
  assert.deepEqual(await b.release(), { released: true });
});

test('active owner is never evicted by time alone; expired lease still busy', async () => {
  let now = 1_000_000;
  const early = new InstanceLocks({ db, now: () => now, leaseMs: 10, staleGraceMs: 0, bootId: 'boot-x' });
  const h = await early.acquire(A, { purpose: 'storage-write', operationId: 'long-copy' });
  now += 10_000; // far past lease expiry, owner process is alive
  const later = new InstanceLocks({ db, now: () => now, staleGraceMs: 0, bootId: 'boot-x' });
  await assert.rejects(() => later.acquire(A, { purpose: 'start' }), (e) => e.code === 'INSTANCE_BUSY');
  assert.equal(locks.inspect(A).operation_id, 'long-copy');
  await h.release();
});

test('waitMs bounded wait returns LOCK_TIMEOUT; dead owner reclaimed after grace', async () => {
  const h = await locks.acquire(A, { purpose: 'start' });
  await assert.rejects(() => locks.acquire(A, { purpose: 'start', waitMs: 120 }), (e) => e.code === 'LOCK_TIMEOUT');
  await h.release();

  // Simulate a crashed owner (dead pid) with a stale heartbeat.
  db.prepare(`INSERT INTO instance_operation_lock
    (instance_id,purpose,owner_pid,owner_boot_id,owner_start_text,owner_token,operation_id,acquired_at_ms,heartbeat_at_ms,expires_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(A, 'core-write', 999_999, 'old', null, 'dead-token', 'dead-op', Date.now(), Date.now(), 1);
  const before = new InstanceLocks({ db, staleGraceMs: 60_000 });
  await assert.rejects(() => before.acquire(A, { purpose: 'start' }), (e) => e.code === 'INSTANCE_BUSY' && e.details.stale === true);
  const afterGrace = new InstanceLocks({ db, staleGraceMs: 0 });
  const reclaimed = await afterGrace.acquire(A, { purpose: 'start', operationId: 'reclaimed' });
  assert.equal(locks.inspect(A).operation_id, 'reclaimed');
  await reclaimed.release();
});

test('nested owner token requires exact live token + compatible purpose; no boolean bypass', async () => {
  const handle = await locks.acquire(A, { purpose: 'storage-write', operationId: 'restore-op' });
  assert.doesNotThrow(() => locks.assertOwned(A, handle.ownerToken, { purpose: 'storage-write' }));
  assert.throws(() => locks.assertOwned(A, handle.ownerToken, { purpose: 'start' }), (e) => e.code === 'LOCK_NOT_OWNED');
  assert.throws(() => locks.assertOwned(A, 'not-the-token', { purpose: 'storage-write' }), (e) => e.code === 'LOCK_NOT_OWNED');
  let ran = false;
  await locks.withLock(A, { purpose: 'storage-write', ownerToken: handle.ownerToken }, () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(locks.inspect(A).operation_id, 'restore-op', 'nested call does not release outer lock');
  await handle.release();
  assert.throws(() => locks.assertOwned(A, handle.ownerToken, { purpose: 'storage-write' }), (e) => e.code === 'LOCK_NOT_OWNED');
});

test('withLock releases on success and on throw; fail-closed without provider', async () => {
  assert.equal(await locks.withLock(A, { purpose: 'config-write' }, async () => 'ok'), 'ok');
  assert.equal(locks.inspect(A), null);
  await assert.rejects(() => locks.withLock(A, { purpose: 'start' }, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(locks.inspect(A), null);
  const { ProcessManager } = await import('../runtime/process-manager.js');
  const { ConfigService } = await import('../runtime/config-service.js');
  const noLocks = new ProcessManager({ db, instances: { get: () => ({ id: A, state: 'stopped' }) }, bindings: { activeForInstance: () => ({}) }, audit: { append() {} }, bus: { publish() {} }, dataDir: dir });
  await assert.rejects(() => noLocks.start(A, { trustJar: true }), (e) => e.code === 'LOCK_UNAVAILABLE');
  const noLocksConfig = new ConfigService({ instances: { get: () => null }, audit: { append() {} }, bus: { publish() {} } });
  await assert.rejects(() => noLocksConfig.write(A, 'server.properties', { content: 'a=1', ifMatch: 'x' }), (e) => e.code === 'LOCK_UNAVAILABLE');
});


test('two live handles same PID/DB but different bootId never evict each other; sessions cannot steal token', async () => {
  let now = 5_000_000;
  const h1 = new InstanceLocks({ db, now: () => now, bootId: 'session-1', staleGraceMs: 0, leaseMs: 10 });
  const h2 = new InstanceLocks({ db, now: () => now, bootId: 'session-2', staleGraceMs: 0, leaseMs: 10 });
  const lock = await h1.acquire(A, { purpose: 'storage-write', operationId: 'long-copy' });
  now += 60_000; // far past lease + grace; both handles are live same-PID
  await assert.rejects(() => h2.acquire(A, { purpose: 'start' }), (e) => e.code === 'INSTANCE_BUSY');
  assert.equal(h1.inspect(A).operation_id, 'long-copy', 'live owner not evicted by time/boot id');
  assert.throws(() => h2.assertOwned(A, lock.ownerToken, { purpose: 'storage-write' }), (e) => e.code === 'LOCK_NOT_OWNED');
  await lock.release();
});

test('operation_id is public and separate from fencing token; inspect never exposes owner_token', async () => {
  const handle = await locks.acquire(A, { purpose: 'config-write' });
  const row = db.prepare('SELECT * FROM instance_operation_lock WHERE instance_id = ?').get(A);
  const view = locks.inspect(A);
  assert.equal(view.owner_token, undefined);
  assert.equal(row.owner_token, handle.ownerToken);
  assert.notEqual(view.operation_id, handle.ownerToken);
  assert.match(view.operation_id, /^op_[0-9a-f]{24}$/);
  await handle.release();
});

test('waitMs clamped and abort signal checked before acquisition', async () => {
  const held = await locks.acquire(A, { purpose: 'start' });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => locks.acquire(A, { purpose: 'config-write', waitMs: 1000, signal: ac.signal }), (e) => e.code === 'ABORT_ERR');
  // Infinity/NaN clamp to 0 => immediate INSTANCE_BUSY, not a hang.
  await assert.rejects(() => locks.acquire(A, { purpose: 'config-write', waitMs: Infinity }), (e) => e.code === 'INSTANCE_BUSY');
  await assert.rejects(() => locks.acquire(A, { purpose: 'config-write', waitMs: NaN }), (e) => e.code === 'INSTANCE_BUSY');
  await held.release();
  assert.equal(await locks.withLock(A, { purpose: 'config-write' }, async () => 'ok'), 'ok');
  assert.equal(locks.inspect(A), null);
});
