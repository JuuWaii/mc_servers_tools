import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { acquireLock, readLock, reclaimStaleLock, isProcessAlive } from '../../../backend/storage/locks.js';

test('O_EXCL 锁：获取/释放/竞争/属主存活', () => {
  const dir = testDir('locks');
  const lockPath = path.join(dir, 'snapshot.lock');
  const lock = acquireLock(lockPath, { purpose: 'test' });
  assert.ok(fs.existsSync(lockPath));
  assert.equal(readLock(lockPath).pid, process.pid);
  assert.throws(() => acquireLock(lockPath, { purpose: 'test2' }), (e) => e.code === 'STORAGE_LOCK_HELD');
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
  const lock2 = acquireLock(lockPath);
  lock2.release();
});

test('属主已死亡的 stale 锁可回收；属主存活的锁不回收', () => {
  const dir = testDir('locks-stale');
  const dead = path.join(dir, 'dead.lock');
  fs.writeFileSync(dead, JSON.stringify({ token: 't', pid: 999999, host: os.hostname(), purpose: 'x', acquiredAtMs: 1 }));
  assert.equal(isProcessAlive(999999), false);
  const lock = acquireLock(dead, { purpose: 'reclaim-test' }); // 自动回收死锁
  assert.ok(lock.token);
  lock.release();

  const live = path.join(dir, 'live.lock');
  fs.writeFileSync(live, JSON.stringify({ token: 't2', pid: process.pid, host: os.hostname(), purpose: 'x', acquiredAtMs: 1 }));
  assert.equal(reclaimStaleLock(live).reclaimed, false);
  assert.throws(() => acquireLock(live), (e) => e.code === 'STORAGE_LOCK_HELD');
});
