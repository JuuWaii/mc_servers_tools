// R8 local DSH panel read-only credential service (private; not wired yet).
//
// Contract: docs/BACKEND_PANEL_CREDENTIALS_TASK.md / docs/LOCAL_PANEL_CREDENTIALS.md.
// Security invariants:
// - mint (browser, local admin) returns only a one-time code; redeem (backend loopback
//   call from the DSH Host) returns the bearer once. Only SHA-256 hashes are stored.
// - This backend is configured for loopback 127.0.0.1 only. The route layer MUST also
//   restrict the accepted socket remoteAddress to 127.0.0.1; this module's transport
//   check validates configured origin/headers, not socket peer identity.
// - Roles are fixed (panel:read) and never taken from the database.
// - No DSH account/profile credentials, no external calls.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isUuid, uuidv7 } from '../core/ids.js';

export const PANEL_CREDENTIAL_CLASS = 'panel:read';
export const PANEL_SCOPES = Object.freeze(['panel:read']);
export const TTL_DEFAULT_MS = 2 * 60 * 60 * 1000;
export const TTL_MAX_MS = 8 * 60 * 60 * 1000;
export const TTL_MIN_MS = 60 * 1000;
export const CODE_TTL_MS = 60 * 1000;
export const RATE_WINDOW_MS = 60 * 1000;
export const MINT_MAX_PER_WINDOW = 5;
export const REDEEM_MAX_PER_WINDOW = 10;
export const REDEEM_MAX_FAILURES = 5;
const MAX_INSTANCES = 50;
const MAX_OPAQUE_CHARS = 128;
const CODE_RE = /^[0-9a-f]{32}$/;
const CORRUPT = 'CREDENTIAL_CORRUPT';
/** The route layer must restrict accepted socket.remoteAddress to exactly this loopback address. */
export const LOCAL_BACKEND_SOCKET = '127.0.0.1';

export class PanelCredentialError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'PanelCredentialError';
    this.code = code;
    this.status = status;
  }
}

const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex');
const lower = (value) => String(value).toLowerCase();

function rawHeaderEntries(headers) {
  if (headers === undefined || headers === null) return [];
  if (typeof headers.entries === 'function') return [...headers.entries()];
  return Object.entries(headers).flatMap(([name, value]) => (Array.isArray(value) ? value.map((item) => [name, String(item)]) : [[name, value === undefined ? '' : String(value)]]));
}

function inspectHeaders(headers) {
  const entries = rawHeaderEntries(headers);
  const seen = new Map();
  for (const [name, value] of entries) {
    const normalized = lower(name);
    if (normalized.startsWith('x-forwarded-') || normalized === 'forwarded' || normalized === 'x-real-ip' || normalized === 'via') {
      throw new PanelCredentialError('FORWARDED_HEADERS', 'proxy/forwarded headers are not accepted', 403);
    }
    if (seen.has(normalized)) throw new PanelCredentialError('DUPLICATE_HEADER', `duplicate header ${normalized}`, 403);
    seen.set(normalized, value);
  }
  return seen;
}

function requireHeader(seen, name, code) {
  const value = seen.get(name);
  if (typeof value !== 'string' || value.length === 0) throw new PanelCredentialError(code, `${name} header is required`, 403);
  if (value.includes(',')) throw new PanelCredentialError('DUPLICATE_HEADER', `${name} must be a single value`, 403);
  return value;
}

/**
 * Pure local-transport gate, independent of HTTP framework.
 * `operation` distinguishes browser mint from server-to-server redeem:
 * - mint: Host must match configured origin and Origin must equal it;
 * - redeem: Host must match configured origin and Origin must be absent (server-to-server).
 * The configured origin must be explicit and loopback 127.0.0.1 only.
 */
export function assertLocalTransport({ operation, headers, remoteEnabled, configuredOrigin }) {
  if (operation !== 'mint' && operation !== 'redeem') throw new PanelCredentialError('BAD_OPERATION', 'operation must be mint or redeem', 500);
  if (remoteEnabled !== false) throw new PanelCredentialError('REMOTE_ENABLED', 'remote access must be disabled', 403);
  let origin;
  try { origin = new URL(String(configuredOrigin)); } catch { throw new PanelCredentialError('BAD_CONFIGURED_ORIGIN', 'configured origin is invalid', 500); }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') throw new PanelCredentialError('BAD_CONFIGURED_ORIGIN', 'configured origin must be http(s)', 500);
  if (origin.hostname !== '127.0.0.1') throw new PanelCredentialError('NON_LOOPBACK_ORIGIN', 'configured origin must be loopback 127.0.0.1', 403);
  if (origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') throw new PanelCredentialError('BAD_CONFIGURED_ORIGIN', 'configured origin must be an origin only', 500);

  const seen = inspectHeaders(headers);
  const expectedHost = origin.host;
  const host = requireHeader(seen, 'host', 'HOST_REJECTED');
  if (lower(host) !== lower(expectedHost)) throw new PanelCredentialError('HOST_REJECTED', 'Host does not match the configured local origin', 403);
  const requestOrigin = seen.get('origin');
  if (operation === 'mint') {
    if (typeof requestOrigin !== 'string' || requestOrigin.length === 0) throw new PanelCredentialError('BROWSER_ORIGIN_REQUIRED', 'browser mint requires Origin', 403);
    if (requestOrigin.includes(',')) throw new PanelCredentialError('DUPLICATE_HEADER', 'Origin must be a single value', 403);
    if (requestOrigin !== origin.origin) throw new PanelCredentialError('BROWSER_ORIGIN_MISMATCH', 'Origin does not match the configured local origin', 403);
  } else {
    if (requestOrigin !== undefined) throw new PanelCredentialError('SERVER_ORIGIN_FORBIDDEN', 'server-to-server redeem must not send Origin', 403);
  }
  return { ok: true, peer: 'configured-loopback-origin' };
}

function normalizeInstanceIds(instanceIds) {
  if (!Array.isArray(instanceIds) || instanceIds.length === 0) throw new PanelCredentialError('BAD_INSTANCE_IDS', 'instanceIds must be a non-empty array');
  if (instanceIds.length > MAX_INSTANCES) throw new PanelCredentialError('BAD_INSTANCE_IDS', `at most ${MAX_INSTANCES} instanceIds are allowed`);
  const unique = new Set();
  for (const id of instanceIds) {
    if (!isUuid(id)) throw new PanelCredentialError('BAD_INSTANCE_IDS', 'every instanceId must be a UUID');
    const canonical = lower(id);
    if (unique.has(canonical)) throw new PanelCredentialError('BAD_INSTANCE_IDS', 'duplicate instanceId');
    unique.add(canonical);
  }
  return [...unique];
}

function normalizeTtl(ttlMs) {
  if (ttlMs === undefined) return TTL_DEFAULT_MS;
  if (!Number.isInteger(ttlMs) || ttlMs < TTL_MIN_MS || ttlMs > TTL_MAX_MS) {
    throw new PanelCredentialError('BAD_TTL', `ttlMs must be an integer in [${TTL_MIN_MS}, ${TTL_MAX_MS}]`);
  }
  return ttlMs;
}

function requireOpaque(value, field) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_OPAQUE_CHARS) {
    throw new PanelCredentialError('BAD_BINDING', `${field} must be a 1..${MAX_OPAQUE_CHARS} character string`);
  }
  return sha256(value);
}

function optionalOpaque(value, field) {
  if (value === undefined || value === null) return undefined;
  return requireOpaque(value, field);
}

function validateRedeemFields({ code, hostBinding, ceremonyChallenge }) {
  if (typeof code !== 'string' || !CODE_RE.test(code)) throw new PanelCredentialError('INVALID_CODE', 'code is invalid', 401);
  if (typeof hostBinding !== 'string' || hostBinding.length === 0 || hostBinding.length > MAX_OPAQUE_CHARS) {
    throw new PanelCredentialError('BAD_BINDING', 'hostBinding is required for redeem', 400);
  }
  if (ceremonyChallenge !== undefined && (typeof ceremonyChallenge !== 'string' || ceremonyChallenge.length === 0 || ceremonyChallenge.length > MAX_OPAQUE_CHARS)) {
    throw new PanelCredentialError('BAD_BINDING', 'ceremonyChallenge is invalid', 400);
  }
}

function sameHash(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Validate a stored row without trusting its role fields; any corruption denies access. */
function validateStoredRow(row) {
  if (row === undefined) throw new PanelCredentialError('INVALID_TOKEN', 'token is invalid', 401);
  if (row.credential_class !== PANEL_CREDENTIAL_CLASS) throw new PanelCredentialError(CORRUPT, 'credential class is corrupted', 401);
  let scopes;
  let instanceIds;
  try {
    scopes = JSON.parse(row.scopes_json);
    instanceIds = JSON.parse(row.instance_ids_json);
  } catch {
    throw new PanelCredentialError(CORRUPT, 'credential metadata is corrupted', 401);
  }
  if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== 'panel:read') throw new PanelCredentialError(CORRUPT, 'credential scopes are corrupted', 401);
  if (!Array.isArray(instanceIds) || instanceIds.length === 0 || instanceIds.length > MAX_INSTANCES) throw new PanelCredentialError(CORRUPT, 'credential instances are corrupted', 401);
  const normalized = new Set();
  for (const id of instanceIds) {
    if (!isUuid(id)) throw new PanelCredentialError(CORRUPT, 'credential instance id is corrupted', 401);
    normalized.add(lower(id));
  }
  return { instanceIds: [...normalized] };
}

/**
 * @param {object} options
 * @param {{prepare: Function}} options.db
 * @param {(instanceId: string) => boolean} options.isInstanceAllowed  existing, non-deleted instance check (server-side truth)
 * @param {() => number} [options.clock]
 * @param {(bytes: number) => Buffer} [options.random]
 * @param {{append: Function} | null} [options.audit]
 * @param {{mintMaxPerWindow?:number, redeemMaxPerWindow?:number, redeemMaxFailures?:number}} [options.limits]
 */
export function createPanelCredentialService({ db, isInstanceAllowed, clock = () => Date.now(), random = (bytes) => randomBytes(bytes), audit = null, limits = {} } = {}) {
  if (db === undefined || typeof db.prepare !== 'function') throw new TypeError('createPanelCredentialService requires a sqlite db');
  if (typeof isInstanceAllowed !== 'function') throw new TypeError('createPanelCredentialService requires isInstanceAllowed(instanceId)');
  const mintMax = Number.isInteger(limits.mintMaxPerWindow) ? limits.mintMaxPerWindow : MINT_MAX_PER_WINDOW;
  const redeemMax = Number.isInteger(limits.redeemMaxPerWindow) ? limits.redeemMaxPerWindow : REDEEM_MAX_PER_WINDOW;
  const failureMax = Number.isInteger(limits.redeemMaxFailures) ? limits.redeemMaxFailures : REDEEM_MAX_FAILURES;
  const now = () => Math.trunc(clock());
  const mintHits = new Map();
  const redeemHits = new Map();
  const redeemFailures = new Map();

  function appendAudit(action, detail) {
    if (audit === null || typeof audit.append !== 'function') return;
    try {
      audit.append({ actor: detail.actor ?? null, action, detail });
    } catch {
      // Audit is a security requirement: fail closed, but never include a bearer/code.
      throw new PanelCredentialError('AUDIT_FAILED', 'audit write failed', 500);
    }
  }
  function checkRate(map, key, max) {
    const at = now();
    const hits = (map.get(key) ?? []).filter((stamp) => at - stamp < RATE_WINDOW_MS);
    if (hits.length >= max) throw new PanelCredentialError('RATE_LIMITED', 'too many attempts', 429);
    hits.push(at);
    map.set(key, hits);
  }
  function noteFailure(rateLimitKey) {
    const key = String(rateLimitKey);
    const count = redeemFailures.get(key) ?? 0;
    const next = count + 1;
    if (next > failureMax) throw new PanelCredentialError('RATE_LIMITED', 'too many redeem failures', 429);
    redeemFailures.set(key, next);
    // Bound failure bookkeeping: drop oldest entries when a misbehaving caller grows it.
    if (redeemFailures.size > 1024) {
      const oldest = redeemFailures.keys().next().value;
      if (oldest !== undefined) redeemFailures.delete(oldest);
    }
    return now();
  }

  return {
    mint({ actor, sessionId = null, instanceIds, ttlMs, hostBinding, ceremonyChallenge } = {}) {
      if (typeof actor !== 'string' || actor.length === 0) throw new PanelCredentialError('BAD_ACTOR', 'actor is required');
      checkRate(mintHits, actor, mintMax);
      const ids = normalizeInstanceIds(instanceIds);
      for (const id of ids) {
        if (isInstanceAllowed(id) !== true) throw new PanelCredentialError('UNKNOWN_INSTANCE', 'instance is missing or deleted', 404);
      }
      const ttl = normalizeTtl(ttlMs);
      const bindingHash = requireOpaque(hostBinding, 'hostBinding'); // required for transfer
      const challengeHash = optionalOpaque(ceremonyChallenge, 'ceremonyChallenge');
      const at = now();
      const id = uuidv7(at);
      const code = random(16).toString('hex');
      const codeHash = sha256(code);
      db.prepare(`INSERT INTO panel_credential
        (id, credential_class, scopes_json, instance_ids_json, code_hash, code_expires_at_ms,
         host_binding_hash, challenge_hash, actor, session_id, token_hash, created_at_ms, expires_at_ms,
         used_at_ms, revoked_at_ms, last_used_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL,NULL,NULL)`).run(
        id, PANEL_CREDENTIAL_CLASS, JSON.stringify([...PANEL_SCOPES]), JSON.stringify(ids), codeHash,
        at + CODE_TTL_MS, bindingHash, challengeHash ?? null, actor, sessionId, at, at + ttl,
      );
      appendAudit('panel.credential.mint', {
        actor, credentialId: id, credentialClass: PANEL_CREDENTIAL_CLASS, instanceIds: ids,
        codeExpiresAtMs: at + CODE_TTL_MS, expiresAtMs: at + ttl,
      });
      return {
        code, codeId: id, expiresAtMs: at + ttl, codeExpiresAtMs: at + CODE_TTL_MS,
        instanceIds: ids, credentialClass: PANEL_CREDENTIAL_CLASS, scopes: [...PANEL_SCOPES], version: 'v1',
      };
    },

    redeem({ code, hostBinding, ceremonyChallenge, rateLimitKey = 'loopback' } = {}) {
      validateRedeemFields({ code, hostBinding, ceremonyChallenge });
      checkRate(redeemHits, String(rateLimitKey), redeemMax);
      const codeHash = sha256(code);
      const failureCount = redeemFailures.get(String(rateLimitKey)) ?? 0;
      if (failureCount > failureMax) throw new PanelCredentialError('RATE_LIMITED', 'too many redeem failures', 429);
      const row = db.prepare('SELECT * FROM panel_credential WHERE code_hash = ?').get(codeHash);
      if (row === undefined) { noteFailure(rateLimitKey); throw new PanelCredentialError('INVALID_CODE', 'code is invalid', 401); }
      if (row.revoked_at_ms !== null) throw new PanelCredentialError('REVOKED', 'credential is revoked', 401);
      if (row.used_at_ms !== null) throw new PanelCredentialError('REDEEM_CONSUMED', 'code was already redeemed', 401);
      const at = now();
      if (row.code_expires_at_ms === null || row.code_expires_at_ms <= at) throw new PanelCredentialError('CODE_EXPIRED', 'code expired', 401);
      if (!sameHash(row.host_binding_hash, sha256(hostBinding))) { noteFailure(rateLimitKey); throw new PanelCredentialError('BINDING_MISMATCH', 'host binding mismatch', 403); }
      if (row.challenge_hash !== null) {
        if (ceremonyChallenge === undefined || !sameHash(row.challenge_hash, sha256(ceremonyChallenge))) {
          noteFailure(rateLimitKey); throw new PanelCredentialError('BINDING_MISMATCH', 'ceremony challenge mismatch', 403);
        }
      }
      const { instanceIds } = validateStoredRow(row);
      const token = random(32).toString('hex');
      const tokenHash = sha256(token);
      const result = db.prepare(`UPDATE panel_credential SET used_at_ms = ?, token_hash = ?
        WHERE id = ? AND code_hash = ? AND used_at_ms IS NULL AND revoked_at_ms IS NULL AND code_expires_at_ms > ?`)
        .run(at, tokenHash, row.id, codeHash, at);
      if (result.changes !== 1) throw new PanelCredentialError('REDEEM_CONSUMED', 'code was already redeemed', 401);
      appendAudit('panel.credential.redeem', {
        actor: row.actor, credentialId: row.id, credentialClass: PANEL_CREDENTIAL_CLASS,
        instanceIds, expiresAtMs: row.expires_at_ms,
      });
      return { token, credentialId: row.id, credentialClass: PANEL_CREDENTIAL_CLASS, scopes: [...PANEL_SCOPES], instanceIds, expiresAtMs: row.expires_at_ms };
    },

    verifyToken(token) {
      if (typeof token !== 'string' || token.length === 0) throw new PanelCredentialError('INVALID_TOKEN', 'token is invalid', 401);
      const row = db.prepare('SELECT * FROM panel_credential WHERE token_hash = ?').get(sha256(token));
      const { instanceIds } = validateStoredRow(row);
      const at = now();
      if (row.revoked_at_ms !== null) throw new PanelCredentialError('REVOKED', 'credential is revoked', 401);
      if (row.expires_at_ms <= at) throw new PanelCredentialError('TOKEN_EXPIRED', 'credential expired', 401);
      db.prepare('UPDATE panel_credential SET last_used_at_ms = ? WHERE id = ?').run(at, row.id);
      return { credentialId: row.id, credentialClass: PANEL_CREDENTIAL_CLASS, scopes: [...PANEL_SCOPES], instanceIds, expiresAtMs: row.expires_at_ms };
    },

    revoke({ credentialId, reason = 'local-admin', actor = 'local-shell' } = {}) {
      if (typeof credentialId !== 'string' || credentialId.length === 0) throw new PanelCredentialError('BAD_CREDENTIAL_ID', 'credentialId is required');
      const auditActor = typeof actor === 'string' && actor.trim().length > 0 ? actor : 'local-shell';
      // The production AuditRepository uses this exact SQLite connection. Do
      // not proceed with a repository explicitly bound to another connection.
      if (audit?.db != null && audit.db !== db) throw new PanelCredentialError('AUDIT_FAILED', 'audit connection mismatch', 500);
      db.exec('SAVEPOINT panel_revoke_audit');
      try {
        const at = now();
        const result = db.prepare('UPDATE panel_credential SET revoked_at_ms = ? WHERE id = ? AND revoked_at_ms IS NULL').run(at, credentialId);
        if (result.changes !== 1) {
          const row = db.prepare('SELECT id FROM panel_credential WHERE id = ?').get(credentialId);
          if (row === undefined) throw new PanelCredentialError('UNKNOWN_CREDENTIAL', 'credential not found', 404);
        } else {
          appendAudit('panel.credential.revoke', { actor: auditActor, credentialId, reason });
        }
        db.exec('RELEASE SAVEPOINT panel_revoke_audit');
        return { revoked: result.changes === 1, credentialId, reason: result.changes === 1 ? reason : 'already-revoked' };
      } catch (error) {
        db.exec('ROLLBACK TO SAVEPOINT panel_revoke_audit');
        db.exec('RELEASE SAVEPOINT panel_revoke_audit');
        throw error;
      }
    },
  };
}
