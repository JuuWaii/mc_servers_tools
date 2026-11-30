// Round23 isolated owner-operation enrollment fixture (test-only, no DSH profile).
//
// Models the user-operated Host-only ceremony without chat/agent tools:
// - daemon/local console provisions a leaf SPKI pin + exact instance allowlist and
//   issues a one-time pair code for the human to read from the local console;
// - the owner surface submits that code + the fingerprint the human compared;
// - the Host stores only the non-secret binding after pin/allowlist match;
// - key rollout invalidates old pins/codes; owner revoke disables reads.
//
// This is NOT the existing adapter and has no network, DSH service, agent tool,
// token, or secret read. The actionable DSH boundary is documented in
// docs/DSH_PANEL_OWNER_ENROLLMENT.md.
import { createHash, randomBytes } from 'node:crypto';

export const OWNER_ENROLLMENT_KEY = 'mc-tools/panel-grant';
export const ENROLLMENT_VERSION = 1;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PIN_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[0-9a-f]{32}$/;
const ORIGIN_RE = /^https:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/;
const CODE_TTL_MS = 60_000;

export class EnrollmentError extends Error {
  constructor(code, message = code) { super(message); this.name = 'EnrollmentError'; this.code = code; }
}

function assertOwner(principal) {
  if (principal?.kind !== 'owner') throw new EnrollmentError('OWNER_REQUIRED', 'owner-only operation');
}
function canonicalIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) throw new EnrollmentError('BAD_ALLOWLIST');
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !UUID_RE.test(id) || id !== id.toLowerCase()) throw new EnrollmentError('BAD_ALLOWLIST');
    if (out.includes(id)) throw new EnrollmentError('BAD_ALLOWLIST');
    out.push(id);
  }
  return out.sort();
}
function normalizeOrigin(value) {
  if (typeof value !== 'string' || !ORIGIN_RE.test(value)) throw new EnrollmentError('BAD_ORIGIN');
  return value.replace(/\/$/, '');
}
function normalizePin(value) {
  if (typeof value !== 'string' || !PIN_RE.test(value)) throw new EnrollmentError('BAD_PIN');
  return value;
}
function sameSet(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * @param {object} [options]
 * @param {() => number} [options.clock]
 * @param {(bytes:number)=>Buffer} [options.random]
 */
export function createOwnerEnrollmentFixture({ clock = () => Date.now(), random = (bytes) => randomBytes(bytes) } = {}) {
  const now = () => Math.trunc(clock());
  let generation = 0;
  let pin = null;
  let origin = null;
  let allowlist = [];
  let revoked = false;
  const codes = new Map(); // codeHash -> {codeHash, pin, origin, allowlist, expiresAtMs, used}
  const hostRecords = new Map(); // credential key -> grant payload

  const daemon = {
    /** Local owner console: provision fresh public pin + exact allowlist. */
    provision({ principal, leafSpkiSha256, backendOrigin, allowedInstanceIds }) {
      assertOwner(principal);
      if (revoked) throw new EnrollmentError('ENROLLMENT_REVOKED');
      pin = normalizePin(leafSpkiSha256);
      origin = normalizeOrigin(backendOrigin);
      allowlist = canonicalIds(allowedInstanceIds);
      generation += 1;
      return { generation, leafSpkiSha256: pin, backendOrigin: origin, allowedInstanceIds: [...allowlist] };
    },

    /** Local owner console displays this one-time pair code; it is read by the human. */
    issuePairCode({ principal, ttlMs = CODE_TTL_MS } = {}) {
      assertOwner(principal);
      if (revoked) throw new EnrollmentError('ENROLLMENT_REVOKED');
      if (pin === null || origin === null || allowlist.length === 0) throw new EnrollmentError('NOT_PROVISIONED');
      if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 10 * 60_000) throw new EnrollmentError('BAD_TTL');
      const code = random(16).toString('hex');
      const codeHash = sha256(code);
      codes.set(codeHash, { codeHash, pin, origin, allowlist: [...allowlist], expiresAtMs: now() + ttlMs, used: false, generation });
      return { pairCode: code, expiresAtMs: now() + ttlMs, leafSpkiSha256: pin, backendOrigin: origin, allowedInstanceIds: [...allowlist] };
    },

    /** Key rollout: a new pin/code; old pin and old codes become invalid. */
    rotateKey({ principal, leafSpkiSha256 }) {
      assertOwner(principal);
      pin = normalizePin(leafSpkiSha256);
      generation += 1;
      for (const entry of codes.values()) entry.used = true; // old codes cannot enroll a new pin
      return { generation, leafSpkiSha256: pin, backendOrigin: origin, allowedInstanceIds: [...allowlist] };
    },

    /** Owner console revokes all outstanding enrollments/codes. */
    revoke({ principal }) {
      assertOwner(principal);
      revoked = true;
      for (const entry of codes.values()) entry.used = true;
      hostRecords.clear();
      return { revoked: true };
    },

    status({ principal } = {}) {
      assertOwner(principal);
      return { provisioned: pin !== null, generation, revoked, leafSpkiSha256: pin, backendOrigin: origin, allowedInstanceIds: [...allowlist], outstandingCodes: [...codes.values()].filter((c) => !c.used).length };
    },
  };

  const host = {
    /**
     * Owner surface submits the human-entered pair code and the locally compared
     * fingerprint. Only exact pin + exact allowlist can commit the non-secret grant.
     */
    async enroll({ principal, pairCode, expectedPin, backendOrigin, allowedInstanceIds } = {}) {
      assertOwner(principal);
      if (revoked) throw new EnrollmentError('ENROLLMENT_REVOKED');
      if (typeof pairCode !== 'string' || !CODE_RE.test(pairCode)) throw new EnrollmentError('BAD_PAIR_CODE');
      const entry = codes.get(sha256(pairCode));
      if (entry === undefined || entry.used) throw new EnrollmentError('PAIR_CODE_INVALID');
      if (entry.expiresAtMs <= now()) { entry.used = true; throw new EnrollmentError('PAIR_CODE_EXPIRED'); }
      let submittedPin;
      let submittedOrigin;
      let submittedIds;
      try {
        submittedPin = normalizePin(expectedPin);
        submittedOrigin = normalizeOrigin(backendOrigin);
        submittedIds = canonicalIds(allowedInstanceIds);
      } catch { entry.used = true; throw new EnrollmentError('PAIR_CODE_INVALID'); }
      if (submittedPin !== entry.pin || submittedOrigin !== entry.origin) { entry.used = true; throw new EnrollmentError('PIN_MISMATCH'); }
      if (!sameSet(submittedIds, entry.allowlist)) { entry.used = true; throw new EnrollmentError('ALLOWLIST_MISMATCH'); }
      entry.used = true;
      // Host credential record stores only non-secret binding material.
      const payload = Object.freeze({
        version: ENROLLMENT_VERSION,
        backendOrigin: entry.origin,
        leafSpkiSha256: entry.pin,
        allowedInstanceIds: Object.freeze([...entry.allowlist]),
        generation: entry.generation,
        enrolledAtMs: now(),
      });
      hostRecords.set(OWNER_ENROLLMENT_KEY, Object.freeze({ kind: 'grant', payload }));
      return { enrolled: true, backendOrigin: payload.backendOrigin, leafSpkiSha256: payload.leafSpkiSha256, allowedInstanceIds: [...payload.allowedInstanceIds] };
    },

    /** Read non-secret binding; no token/code is present or returned. */
    record({ principal } = {}) {
      assertOwner(principal);
      const record = hostRecords.get(OWNER_ENROLLMENT_KEY);
      if (record === undefined) return null;
      const { payload } = record;
      return { backendOrigin: payload.backendOrigin, leafSpkiSha256: payload.leafSpkiSha256, allowedInstanceIds: [...payload.allowedInstanceIds], generation: payload.generation, enrolledAtMs: payload.enrolledAtMs };
    },

    /** Exact allowlist read gate; also invalidates when the daemon pin rolled. */
    authorizeRead({ principal, instanceId } = {}) {
      assertOwner(principal);
      if (revoked) return false;
      const record = hostRecords.get(OWNER_ENROLLMENT_KEY);
      if (record === undefined) return false;
      const payload = record.payload;
      if (payload.leafSpkiSha256 !== pin || payload.backendOrigin !== origin) return false; // key rollout
      return payload.allowedInstanceIds.includes(instanceId);
    },

    /** Owner clears the Host grant; no daemon mutation. */
    revoke({ principal } = {}) {
      assertOwner(principal);
      hostRecords.delete(OWNER_ENROLLMENT_KEY);
      return { revoked: true };
    },
  };

  return { daemon, host };
}
