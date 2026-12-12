// Cross-process mutation gate for one instance (one row), separate from the
// process lifetime lock (instance_lock). Active owners are NEVER evicted by time
// alone; stale rows are reclaimed only after the owner pid/start identity is
// invalid and a grace period has elapsed. Nested callers must present the exact
// current owner token (no boolean bypass) and a compatible purpose.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { ERRORS } from '../core/errors.js';

export const LOCK_PURPOSES = new Set([
  'start', 'stop', 'core-write', 'config-write', 'storage-write', 'save', 'restore', 'delete', 'rename', 'java-binding',
]);

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function readStartText(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export class InstanceLocks {
  constructor({ db, ownerPid = process.pid, bootId = null, staleGraceMs = 30_000, leaseMs = 120_000, now = Date.now, beforeAcquire = null } = {}) {
    this.db = db;
    this.beforeAcquire = beforeAcquire;
    this.ownerPid = ownerPid;
    this.bootId = bootId ?? String(Date.now());
    this.staleGraceMs = staleGraceMs;
    this.leaseMs = leaseMs;
    this.now = now;
    this.ownerStartText = readStartText(ownerPid);
  }

  #holderDetails(row) {
    return {
      holderPid: row.owner_pid,
      holderPurpose: row.purpose,
      holderOperationId: row.operation_id,
      holderBootId: row.owner_boot_id,
      acquiredAtMs: row.acquired_at_ms,
      heartbeatAtMs: row.heartbeat_at_ms,
    };
  }

  #ownerValid(row) {
    // Process liveness + ps start identity govern staleness. The caller's
    // per-handle bootId is an authorization identity, NOT a takeover reason:
    // two live handles in the same PID against one DB must not evict each other.
    if (!pidAlive(row.owner_pid)) return false;
    const current = readStartText(row.owner_pid);
    if (row.owner_start_text && current && row.owner_start_text !== current) return false;
    return true;
  }

  #tryAcquire(instanceId, purpose, operationId) {
    if (!LOCK_PURPOSES.has(purpose)) throw ERRORS.BAD_REQUEST(`未知锁 purpose：${purpose}`);
    const now = this.now();
    const token = randomBytes(24).toString('hex');
    const publicOperationId = operationId ?? `op_${randomBytes(12).toString('hex')}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM instance_operation_lock WHERE instance_id = ?').get(instanceId);
      if (row) {
        if (this.#ownerValid(row)) throw ERRORS.INSTANCE_BUSY(this.#holderDetails(row));
        // Owner is invalid (dead pid / mismatched start identity). Respect a
        // grace window so transient ps/pid races don't allow takeover.
        if (now - row.heartbeat_at_ms < this.staleGraceMs) throw ERRORS.INSTANCE_BUSY({ ...this.#holderDetails(row), stale: true });
        this.db.prepare('DELETE FROM instance_operation_lock WHERE instance_id = ?').run(instanceId);
      }
      this.beforeAcquire?.(instanceId, purpose);
      this.db.prepare(`INSERT INTO instance_operation_lock
        (instance_id, purpose, owner_pid, owner_boot_id, owner_start_text, owner_token, operation_id,
         acquired_at_ms, heartbeat_at_ms, expires_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
        instanceId, purpose, this.ownerPid, this.bootId, this.ownerStartText, token,
        publicOperationId, now, now, now + this.leaseMs,
      );
      this.db.exec('COMMIT');
      return this.#handle(instanceId, purpose, token, publicOperationId, now + this.leaseMs);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  #handle(instanceId, purpose, token, operationId, expiresAtMs) {
    return {
      instanceId,
      purpose,
      operationId,
      ownerToken: token,
      expiresAtMs,
      release: async () => this.release(instanceId, token),
      heartbeat: async () => this.heartbeat(instanceId, token),
    };
  }

  async acquire(instanceId, { purpose, waitMs = 0, operationId = null, signal = null } = {}) {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });
    const requestedWait = Number(waitMs);
    const wait = Number.isFinite(requestedWait) ? Math.min(60_000, Math.max(0, requestedWait)) : 0;
    const deadline = this.now() + wait;
    for (;;) {
      try {
        return this.#tryAcquire(instanceId, purpose, operationId);
      } catch (error) {
        if (error.code !== 'INSTANCE_BUSY') throw error;
        if (this.now() >= deadline) {
          if (wait > 0) throw ERRORS.LOCK_TIMEOUT({ ...error.details, purpose, waitedMs: wait });
          throw error;
        }
        await sleep(Math.min(50, Math.max(1, deadline - this.now())), signal);
      }
    }
  }

  async release(instanceId, ownerToken) {
    if (typeof ownerToken !== 'string' || !ownerToken) throw ERRORS.LOCK_NOT_OWNED({ instanceId });
    const result = this.db.prepare(
      'DELETE FROM instance_operation_lock WHERE instance_id = ? AND owner_token = ?',
    ).run(instanceId, ownerToken);
    return { released: result.changes === 1 };
  }

  async heartbeat(instanceId, ownerToken) {
    const now = this.now();
    const result = this.db.prepare(`UPDATE instance_operation_lock
      SET heartbeat_at_ms = ?, expires_at_ms = ? WHERE instance_id = ? AND owner_token = ?`)
      .run(now, now + this.leaseMs, instanceId, ownerToken);
    if (result.changes !== 1) throw ERRORS.LOCK_LOST({ instanceId });
    return { expiresAtMs: now + this.leaseMs };
  }

  /** Nested/in-process ownership proof: exact current token + exact purpose. */
  assertOwned(instanceId, ownerToken, { purpose } = {}) {
    const row = this.db.prepare('SELECT * FROM instance_operation_lock WHERE instance_id = ?').get(instanceId);
    if (!row || row.owner_token !== ownerToken) throw ERRORS.LOCK_NOT_OWNED({ instanceId });
    if (row.owner_pid !== this.ownerPid) throw ERRORS.LOCK_NOT_OWNED({ instanceId, reason: 'CROSS_PROCESS_TOKEN' });
    if (row.owner_boot_id !== this.bootId) throw ERRORS.LOCK_NOT_OWNED({ instanceId, reason: 'SESSION_IDENTITY_MISMATCH' });
    if (purpose && row.purpose !== purpose) {
      throw ERRORS.LOCK_NOT_OWNED({ instanceId, expectedPurpose: purpose, holderPurpose: row.purpose });
    }
    if (!this.#ownerValid(row)) throw ERRORS.LOCK_LOST({ instanceId });
    return this.#holderDetails(row);
  }

  async withLock(instanceId, { purpose, waitMs = 0, operationId = null, signal = null, ownerToken = null } = {}, fn) {
    if (typeof fn !== 'function') throw ERRORS.BAD_REQUEST('withLock 需要 fn');
    if (ownerToken) {
      // Named nested path: verify live DB token + exact purpose; never release.
      this.assertOwned(instanceId, ownerToken, { purpose });
      return fn({ instanceId, purpose, operationId, ownerToken, nested: true });
    }
    const handle = await this.acquire(instanceId, { purpose, waitMs, operationId, signal });
    if (signal?.aborted) {
      await handle.release().catch(() => {});
      throw Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });
    }
    const timer = setInterval(() => {
      this.heartbeat(instanceId, handle.ownerToken).catch(() => {});
    }, Math.max(1000, Math.floor(this.leaseMs / 2)));
    timer.unref?.();
    try {
      return await fn({
        instanceId, purpose, operationId: handle.operationId,
        ownerToken: handle.ownerToken, expiresAtMs: handle.expiresAtMs, nested: false,
      });
    } finally {
      clearInterval(timer);
      await handle.release().catch(() => {});
    }
  }

  /** Read-only inspection for diagnostics/tests. */
  inspect(instanceId) {
    const row = this.db.prepare('SELECT * FROM instance_operation_lock WHERE instance_id = ?').get(instanceId);
    if (!row) return null;
    return {
      instance_id: row.instance_id,
      purpose: row.purpose,
      owner_pid: row.owner_pid,
      owner_boot_id: row.owner_boot_id,
      operation_id: row.operation_id,
      acquired_at_ms: row.acquired_at_ms,
      heartbeat_at_ms: row.heartbeat_at_ms,
      expires_at_ms: row.expires_at_ms,
      // owner_token is intentionally never exposed via inspect/HTTP.
    };
  }
}
