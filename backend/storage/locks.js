// 存储操作互斥锁：Node 没有 flock 绑定，用 O_EXCL 原子创建锁文件。
// 锁内容含 pid/进程启动时间/主机，释放前校验 token；只在持锁进程已死亡时允许回收，
// 避免把仍在运行的锁误判为过期（ttl 只用于告警，不用于自动抢占）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { STORAGE_ERRORS } from './errors.js';

export const DEFAULT_LOCK_TTL_MS = 6 * 60 * 60 * 1000;

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM'; // 存在但无权限：视为存活
  }
}

export function processStartMarker(now = Date.now()) {
  return Math.round(now - process.uptime() * 1000);
}

/**
 * 尝试获取锁。成功返回句柄；已有有效锁时抛 STORAGE_LOCK_HELD。
 * @param {string} lockPath
 * @param {{now?: number, pid?: number, ttlMs?: number, purpose?: string, allowStaleReclaim?: boolean}} [opts]
 */
export function acquireLock(lockPath, opts = {}) {
  const { now = Date.now(), pid = process.pid, ttlMs = DEFAULT_LOCK_TTL_MS, purpose = 'storage', allowStaleReclaim = true } = opts;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const record = {
    schema: 'mc001.storage.lock.v1',
    token: randomUUID(),
    pid,
    startMarkerMs: processStartMarker(now),
    host: os.hostname(),
    purpose,
    acquiredAtMs: now,
    ttlMs,
  };
  const payload = JSON.stringify(record);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, payload + '\n');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        path: lockPath,
        token: record.token,
        pid,
        acquiredAtMs: now,
        release() {
          try {
            const current = readLock(lockPath);
            if (current?.token === record.token) fs.rmSync(lockPath, { force: true });
          } catch {
            /* 已删除 */
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = readLock(lockPath);
      if (!existing) continue; // 竞态：锁刚被删除，重试一次
      if (allowStaleReclaim && !isProcessAlive(existing.pid) && existing.host === os.hostname()) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
      throw STORAGE_ERRORS.LOCK_HELD({
        lockPath,
        holder: { pid: existing.pid, host: existing.host, purpose: existing.purpose, acquiredAtMs: existing.acquiredAtMs },
        reason: isProcessAlive(existing.pid) ? 'held-by-live-process' : 'held-by-other-host',
      });
    }
  }
  throw STORAGE_ERRORS.LOCK_HELD({ lockPath, reason: 'race-retry-failed' });
}

export function readLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.pid === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

/** 供测试/运维：显式回收"属主已死亡"的锁。 */
export function reclaimStaleLock(lockPath) {
  const existing = readLock(lockPath);
  if (!existing) return { reclaimed: false, reason: 'missing' };
  if (isProcessAlive(existing.pid)) return { reclaimed: false, reason: 'owner-alive' };
  fs.rmSync(lockPath, { force: true });
  return { reclaimed: true, holder: existing };
}
