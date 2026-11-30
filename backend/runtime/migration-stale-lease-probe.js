// Round70 private READ-ONLY stale migration lease probe. It classifies an
// instance_operation_lock row using pid liveness/start identity, boot id, and
// the existing heartbeat/stale-grace semantics. It never deletes/reclaims or
// writes DB; safe claim is an explicit caller action using existing CAS.
import { execFileSync } from 'node:child_process';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIGRATION_PURPOSES = new Set(['core-write', 'migration']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function probeOwner(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'unknown', error: 'INVALID_PID', startText: null };
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return { status: 'dead', error: 'ESRCH', startText: null };
    // EPERM or any other error cannot be treated as dead/reclaimable.
    return { status: 'unknown', error: e.code ?? 'LIVENESS_UNKNOWN', startText: null };
  }
  const startText = readStartText(pid);
  if (!startText) return { status: 'unknown', error: 'START_TEXT_MISSING', startText: null };
  return { status: 'alive', error: null, startText };
}
function readStartText(pid) {
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1500, maxBuffer: 4096 }).trim() || null; } catch { return null; }
}
function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { for (const k of Object.keys(v)) deepFreeze(v[k]); Object.freeze(v); }
  return v;
}
export function classifyStaleMigrationLease({ db, instanceId, now = Date.now(), staleGraceMs = 30_000, requesterBootId = null } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('LEASE_PROBE_INVALID', '需要 SQLite db');
  if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) fail('LEASE_PROBE_INVALID', 'instanceId 必须是 UUID');
  if (!Number.isFinite(now) || now < 0 || !Number.isFinite(staleGraceMs) || staleGraceMs < 0) fail('LEASE_PROBE_INVALID', 'time/grace 非法');
  const row = db.prepare(`SELECT instance_id,purpose,owner_pid,owner_boot_id,owner_start_text,owner_token,
    operation_id,acquired_at_ms,heartbeat_at_ms,expires_at_ms
    FROM instance_operation_lock WHERE instance_id=?`).get(instanceId);
  const base = { schemaVersion: 1, instanceId, observedOnly: true, authorization: false, publicationAuthorized: false, noWrites: true, evidence: null, reclaimable: false, state: 'unknown', reason: 'UNKNOWN' };
  if (!row) return deepFreeze({ ...base, state: 'none', reason: 'NO_LEASE' });
  if (row.instance_id !== instanceId) return deepFreeze({ ...base, state: 'unknown', reason: 'ROW_MISMATCH' });
  if (!MIGRATION_PURPOSES.has(row.purpose)) return deepFreeze({ ...base, state: 'foreign_purpose', reason: 'NOT_MIGRATION_LEASE', evidence: { purpose: row.purpose } });
  if (!Number.isInteger(row.owner_pid) || row.owner_pid <= 0 || !row.owner_token
    || !Number.isInteger(row.acquired_at_ms) || !Number.isInteger(row.heartbeat_at_ms)
    || !Number.isInteger(row.expires_at_ms)) {
    return deepFreeze({ ...base, state: 'unknown', reason: 'LEASE_FIELDS_INVALID' });
  }
  if (row.acquired_at_ms < 0 || row.heartbeat_at_ms < 0 || row.expires_at_ms < 0
    || row.acquired_at_ms > row.heartbeat_at_ms || row.heartbeat_at_ms > row.expires_at_ms) {
    return deepFreeze({ ...base, state: 'unknown', reason: 'LEASE_TIME_INVALID' });
  }
  const owner = probeOwner(row.owner_pid);
  const alive = owner.status === 'alive';
  const bootMatches = requesterBootId !== null && row.owner_boot_id === requesterBootId;
  if (owner.status === 'unknown') {
    return deepFreeze({ ...base, state: 'owner_liveness_unknown', reason: owner.error === 'START_TEXT_MISSING' ? 'OWNER_START_UNKNOWN' : 'OWNER_LIVENESS_UNKNOWN', evidence: deepFreeze({ ownerPid: row.owner_pid, liveness: 'unknown', livenessError: owner.error, ownerBootId: row.owner_boot_id ?? null, requesterBootId, bootMatches, acquiredAtMs: row.acquired_at_ms, heartbeatAtMs: row.heartbeat_at_ms, expiresAtMs: row.expires_at_ms, staleGraceMs, now }) });
  }
  const startMismatch = Boolean(alive && row.owner_start_text && owner.startText && row.owner_start_text !== owner.startText);
  const withinGrace = now - row.heartbeat_at_ms < staleGraceMs;
  const evidence = deepFreeze({
    purpose: row.purpose, ownerPid: row.owner_pid, ownerStartText: row.owner_start_text ?? null, currentStartText: owner.startText,
    ownerBootId: row.owner_boot_id ?? null, requesterBootId, bootMatches,
    acquiredAtMs: row.acquired_at_ms, heartbeatAtMs: row.heartbeat_at_ms, expiresAtMs: row.expires_at_ms,
    liveness: owner.status, livenessError: owner.error, startMismatch, staleGraceMs, withinGrace, now,
  });
  if (alive && !startMismatch) {
    const expired = row.expires_at_ms <= now;
    return deepFreeze({ ...base, state: expired ? 'active_expired_lease' : 'active', reason: expired ? 'LIVE_OWNER_LEASE_EXPIRED_NOT_RECLAIMABLE' : 'LIVE_OWNER', evidence });
  }
  if (withinGrace) return deepFreeze({ ...base, state: 'stale_grace_wait', reason: startMismatch ? 'PID_START_MISMATCH_WITHIN_STALE_GRACE' : 'OWNER_DEAD_WITHIN_STALE_GRACE', evidence });
  return deepFreeze({ ...base, state: startMismatch ? 'pid_reused_reclaimable' : 'stale_reclaimable', reason: startMismatch ? 'PID_START_MISMATCH_AFTER_GRACE' : 'OWNER_DEAD_AFTER_GRACE', evidence, reclaimable: true });
}
