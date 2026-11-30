// R8 candidate Host-only panel enrollment service (NOT mounted in the active bundle).
//
// Actual live owner path (installed @deepseek-ai/dsh-client-connection):
//   ctx.connection.fetch.register({ path, methods, requestBody, fetch })
// Exact Fetch routes are owner-only: only owner Peers reach them; every other
// principal is answered 403 by the shared handler. This service registers one
// exact POST route, `/api/mc-panel/enroll`, and never exposes an agent Tool or a
// chat path. It has no dsh imports (dependencies are injected) and is not
// imported by dsh-bundle/index.js yet.
//
// Hardened contract:
// - exact configured owner origin (and matching Origin/Sec-Fetch-Site);
// - exact body keys only, JSON content type, bounded bytes before parsing;
// - token only in ctx.credentials (GrantRecord); never in URL/log/response;
// - one explicit in-flight enrollment/revoke at a time; a disposed service
//   cannot commit a late grant; final write is credential-CAS checked.
import { randomBytes, createHash } from 'node:crypto';

export const ENROLLMENT_ROUTE = '/api/mc-panel/enroll';
export const DSH_FETCH_ORIGIN = 'http://dsh.internal';
const FORWARDING_HEADERS = Object.freeze(['forwarded', 'via', 'proxy-connection', 'x-forwarded-for', 'x-real-ip']);
const ROUTE_RE = /^\/api\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
export const PANEL_GRANT_KEY = 'mc-tools-candidate/panel-grant';
export const ENROLLMENT_AUTHORIZATION_KIND = 'owner-local-pairing';
export const ENROLLMENT_VERSION = 1;
const PIN_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[0-9a-f]{32}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER_ORIGIN_RE = /^https?:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/;
const BACKEND_ORIGIN_RE = /^https:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/;
const GRANT_KEY_RE = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_BODY_BYTES = 16 * 1024;
const PANEL_CLASS = 'panel:read';
const HOST_BINDING_PROVENANCE = 'owner-console-entered-v1';
const sha256Hex = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const ALLOWED_BODY_KEYS = new Set(['authorization', 'pairCode', 'hostBinding', 'expectedSpkiSha256', 'expectedInstanceIds']);

export class HostEnrollmentError extends Error {
  constructor(code, message = code, status = 400) { super(message); this.name = 'HostEnrollmentError'; this.code = code; this.status = status; }
}

function assertOwner(principal) {
  if (principal?.kind !== 'owner') throw new HostEnrollmentError('OWNER_REQUIRED', 'owner-only operation', 403);
}
function assertAuthorization(authorization) {
  if (authorization === null || typeof authorization !== 'object' || Array.isArray(authorization)) {
    throw new HostEnrollmentError('EXPLICIT_AUTHORIZATION_REQUIRED', 'explicit owner authorization is required', 403);
  }
  const keys = Object.keys(authorization).sort().join(',');
  if (keys !== 'confirm,kind' || authorization.kind !== ENROLLMENT_AUTHORIZATION_KIND || authorization.confirm !== true) {
    throw new HostEnrollmentError('EXPLICIT_AUTHORIZATION_REQUIRED', 'explicit confirmed owner authorization is required', 403);
  }
}
function normalizeOwnerOrigin(value) {
  if (typeof value !== 'string' || !OWNER_ORIGIN_RE.test(value)) throw new HostEnrollmentError('BAD_OWNER_ORIGIN');
  return value.replace(/\/$/, '');
}
function normalizeBackendOrigin(value) {
  if (typeof value !== 'string' || !BACKEND_ORIGIN_RE.test(value)) throw new HostEnrollmentError('BAD_BACKEND_ORIGIN');
  return value.replace(/\/$/, '');
}
function normalizeGrantKey(value) {
  if (typeof value !== 'string' || value !== PANEL_GRANT_KEY || !GRANT_KEY_RE.test(value)) throw new HostEnrollmentError('BAD_GRANT_KEY');
  return value;
}
function normalizePin(value) {
  if (typeof value !== 'string' || !PIN_RE.test(value)) throw new HostEnrollmentError('BAD_FINGERPRINT');
  return value;
}
function normalizeIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) throw new HostEnrollmentError('BAD_ALLOWLIST');
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !UUID_RE.test(id) || id !== id.toLowerCase()) throw new HostEnrollmentError('BAD_ALLOWLIST');
    if (out.includes(id)) throw new HostEnrollmentError('BAD_ALLOWLIST');
    out.push(id);
  }
  return out.sort();
}
function sameSet(a, b) { return a.length === b.length && a.every((value, index) => value === b[index]); }
function sameRecord(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function statusFor(code) {
  if (code === 'OWNER_REQUIRED' || code === 'EXPLICIT_AUTHORIZATION_REQUIRED' || code === 'ORIGIN_MISMATCH' || code === 'CSRF_REJECTED' || code === 'OWNER_HOST_MISMATCH' || code === 'FORWARDED_HEADERS_REJECTED') return 403;
  if (code === 'REDEEM_FAILED' || code === 'IDENTITY_MISMATCH') return 502;
  if (code === 'ENROLLMENT_BUSY' || code === 'CREDENTIAL_CONFLICT' || code === 'ALLOWLIST_MISMATCH') return 409;
  if (code === 'SERVICE_DISPOSED') return 503;
  if (code === 'REMOTE_AUTHORITIES_NOT_SUPPORTED') return 500;
  if (code === 'BODY_TOO_LARGE') return 413;
  return 400;
}

function readBoundedJson(request, maxBytes) {
  const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new HostEnrollmentError('BAD_CONTENT_TYPE');
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new HostEnrollmentError('BODY_TOO_LARGE', 'body too large', 413);
  return (async () => {
    if (request.body === null) {
      const buffer = Buffer.from(await request.arrayBuffer());
      if (buffer.length > maxBytes) throw new HostEnrollmentError('BODY_TOO_LARGE', 'body too large', 413);
      try { return JSON.parse(buffer.toString('utf8')); } catch { throw new HostEnrollmentError('BAD_BODY'); }
    }
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new HostEnrollmentError('BODY_TOO_LARGE', 'body too large', 413); }
        chunks.push(Buffer.from(value));
      }
    } finally { try { reader.releaseLock(); } catch { /* ignore */ } }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HostEnrollmentError('BAD_BODY'); }
  })();
}

/**
 * @param {object} options
 * @param {{fetch: {register: Function}}} options.connection exact owner-only Fetch registry
 * @param {{modifyRecord: Function, readRecord: Function, deleteRecord: Function}} options.credentials
 * @param {(input: {pairCode:string, hostBinding:string, expectedSpkiSha256:string, backendOrigin:string}) => Promise<{token:string, credentialId:string, instanceIds:string[], expiresAtMs:number}>} options.redeem
 * @param {string} options.allowedOwnerOrigin exact same-origin owner UI origin
 * @param {string} options.backendOrigin exact https loopback daemon origin (config-owned, never request-supplied)
 * @param {string} [options.grantKey='mc-tools-candidate/panel-grant'] production must pass credentialKey('mc-tools-candidate','panel-grant') for exactly this package-owned key
 * @param {() => number} [options.clock]
 */
export function createHostEnrollmentService({ connection, credentials, redeem, allowedOwnerOrigin, backendOrigin, grantKey = PANEL_GRANT_KEY, route = ENROLLMENT_ROUTE, clock = () => Date.now() } = {}) {
  if (connection === undefined || typeof connection.fetch?.register !== 'function' || typeof connection.requestRejection !== 'function') throw new HostEnrollmentError('BAD_CONNECTION');
  if (connection.allowsRemoteAuthorities !== false) throw new HostEnrollmentError('REMOTE_AUTHORITIES_NOT_SUPPORTED');
  if (credentials === undefined || typeof credentials.modifyRecord !== 'function' || typeof credentials.deleteRecord !== 'function' || typeof credentials.readRecord !== 'function') throw new HostEnrollmentError('BAD_CREDENTIALS');
  if (typeof redeem !== 'function') throw new HostEnrollmentError('BAD_REDEEM');
  const ownerOrigin = normalizeOwnerOrigin(allowedOwnerOrigin);
  const daemonOrigin = normalizeBackendOrigin(backendOrigin);
  const key = normalizeGrantKey(grantKey);
  if (typeof route !== 'string' || !ROUTE_RE.test(route)) throw new HostEnrollmentError('BAD_ROUTE');
  let disposed = false;
  let operation = null;
  let operationSeq = 0;

  async function withFlight(fn) {
    if (disposed) throw new HostEnrollmentError('SERVICE_DISPOSED', 'enrollment service is disposed', 503);
    if (operation !== null) throw new HostEnrollmentError('ENROLLMENT_BUSY', 'another enrollment/revoke is in flight', 409);
    const token = { id: ++operationSeq };
    operation = token;
    try { return await fn(token); } finally { if (operation === token) operation = null; }
  }
  function assertActive(token) {
    if (disposed || operation !== token) throw new HostEnrollmentError('SERVICE_DISPOSED', 'enrollment service is disposed', 503);
  }

  async function startPairing({ principal, authorization, pairCode, hostBinding, expectedSpkiSha256, expectedInstanceIds } = {}) {
    assertOwner(principal);
    assertAuthorization(authorization);
    if (typeof pairCode !== 'string' || !CODE_RE.test(pairCode)) throw new HostEnrollmentError('BAD_PAIR_CODE');
    if (typeof hostBinding !== 'string' || hostBinding.length === 0 || hostBinding.length > 128) throw new HostEnrollmentError('BAD_HOST_BINDING');
    const pin = normalizePin(expectedSpkiSha256);
    const requestedIds = normalizeIds(expectedInstanceIds);
    return withFlight(async (token) => {
      const prior = await credentials.readRecord(key);
      let redeemed;
      try {
        // The injected implementation must verify pinned TLS before writing the
        // pair code; this module never constructs a URL or logs the code.
        redeemed = await redeem({ pairCode, hostBinding, expectedSpkiSha256: pin, backendOrigin: daemonOrigin });
      } catch {
        throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502);
      }
      if (redeemed === null || typeof redeemed !== 'object') throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502);
      if (typeof redeemed.token !== 'string' || !TOKEN_RE.test(redeemed.token)) throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502);
      if (typeof redeemed.credentialId !== 'string' || redeemed.credentialId.length === 0) throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502);
      if (redeemed.credentialClass !== PANEL_CLASS) throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502);
      if (!Array.isArray(redeemed.scopes) || redeemed.scopes.length !== 1 || redeemed.scopes[0] !== PANEL_CLASS) throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502);
      if (!Number.isInteger(redeemed.expiresAtMs) || redeemed.expiresAtMs <= clock()) throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502);
      let returnedIds;
      try { returnedIds = normalizeIds(redeemed.instanceIds); } catch { throw new HostEnrollmentError('REDEEM_FAILED', 'daemon redemption failed', 502); }
      if (!sameSet(returnedIds, requestedIds)) throw new HostEnrollmentError('ALLOWLIST_MISMATCH', 'daemon allowlist does not match owner request', 409);

      const hostBindingId = randomBytes(16).toString('hex');
      const payload = Object.freeze({
        version: ENROLLMENT_VERSION,
        token: redeemed.token, // credentials record only; never public
        credentialId: redeemed.credentialId,
        credentialClass: PANEL_CLASS,
        scopes: Object.freeze([PANEL_CLASS]),
        backendOrigin: daemonOrigin,
        leafSpkiSha256: pin,
        allowedInstanceIds: Object.freeze([...returnedIds]),
        expiresAtMs: redeemed.expiresAtMs,
        enrolledAtMs: clock(),
        hostBindingId,
        hostBindingDigest: sha256Hex(hostBinding),
        hostBindingProvenance: HOST_BINDING_PROVENANCE,
      });
      assertActive(token);
      await credentials.modifyRecord(key, async (current) => {
        assertActive(token);
        if (!sameRecord(current, prior)) throw new HostEnrollmentError('CREDENTIAL_CONFLICT', 'credential record changed during enrollment', 409);
        if (current !== undefined && current?.kind !== 'grant') throw new HostEnrollmentError('CREDENTIAL_CONFLICT', 'credential record type conflict', 409);
        return Object.freeze({ kind: 'grant', payload });
      });
      return { enrolled: true, backendOrigin: daemonOrigin, leafSpkiSha256: pin, allowedInstanceIds: [...returnedIds], expiresAtMs: redeemed.expiresAtMs };
    });
  }

  async function status({ principal } = {}) {
    assertOwner(principal);
    if (disposed) throw new HostEnrollmentError('SERVICE_DISPOSED', 'enrollment service is disposed', 503);
    const record = await credentials.readRecord(key);
    if (record === undefined) return { configured: false, status: 'empty' };
    if (record?.kind !== 'grant' || record.payload === null || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
      return { configured: true, status: 'invalid' };
    }
    const payload = record.payload;
    const originValid = payload.backendOrigin === daemonOrigin;
    const pinValid = typeof payload.leafSpkiSha256 === 'string' && PIN_RE.test(payload.leafSpkiSha256);
    const expiryValid = Number.isInteger(payload.expiresAtMs);
    const classValid = payload.credentialClass === PANEL_CLASS && Array.isArray(payload.scopes) && payload.scopes.length === 1 && payload.scopes[0] === PANEL_CLASS;
    const bindingValid = typeof payload.hostBindingId === 'string' && /^[0-9a-f]{32}$/.test(payload.hostBindingId) && typeof payload.hostBindingDigest === 'string' && /^[0-9a-f]{64}$/.test(payload.hostBindingDigest) && payload.hostBindingProvenance === HOST_BINDING_PROVENANCE;
    let idsValid = Array.isArray(payload.allowedInstanceIds) && payload.allowedInstanceIds.length > 0 && payload.allowedInstanceIds.length <= 50;
    if (idsValid) {
      try { normalizeIds(payload.allowedInstanceIds); } catch { idsValid = false; }
    }
    if (!originValid || !pinValid || !expiryValid || !idsValid || !classValid || !bindingValid) return { configured: true, status: 'invalid' };
    return {
      configured: true,
      status: 'valid',
      credentialClass: PANEL_CLASS,
      scopes: [PANEL_CLASS],
      backendOrigin: daemonOrigin,
      leafSpkiSha256: payload.leafSpkiSha256,
      allowedInstanceIds: [...payload.allowedInstanceIds].sort(),
      expiresAtMs: payload.expiresAtMs,
      hostBindingId: payload.hostBindingId,
      hostBindingProvenance: HOST_BINDING_PROVENANCE,
    };
  }

  async function revoke({ principal, authorization } = {}) {
    assertOwner(principal);
    assertAuthorization(authorization);
    return withFlight(async (token) => {
      const prior = await credentials.readRecord(key);
      assertActive(token);
      if (prior === undefined) return { revoked: false, status: 'empty' };
      assertActive(token);
      // deleteRecord has no native CAS; single-flight excludes this service's
      // own concurrent writer, and assertActive blocks a post-dispose commit.
      await credentials.deleteRecord(key);
      return { revoked: true, status: 'revoked' };
    });
  }

  const unregister = connection.fetch.register({
    path: route,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      if (disposed) return Response.json({ error: { code: 'SERVICE_DISPOSED' } }, { status: 503, headers: { 'cache-control': 'no-store' } });
      try {
        const url = new URL(request.url);
        if (url.origin !== DSH_FETCH_ORIGIN || url.pathname !== route || url.search !== '' || url.hash !== '') {
          throw new HostEnrollmentError('ORIGIN_MISMATCH', 'only DSH exact Fetch sentinel origin/route is accepted', 403);
        }
        const expectedHost = new URL(ownerOrigin).host;
        const hostHeader = request.headers.get('host');
        if (hostHeader === null || hostHeader.toLowerCase() !== expectedHost.toLowerCase()) {
          throw new HostEnrollmentError('OWNER_HOST_MISMATCH', 'exact owner Host required', 403);
        }
        for (const name of request.headers.keys()) {
          if (name.startsWith('x-forwarded-') || FORWARDING_HEADERS.includes(name)) {
            throw new HostEnrollmentError('FORWARDED_HEADERS_REJECTED', 'forwarding headers are not accepted', 403);
          }
        }
        // Reuse DSH Connection's own Host/Origin fence and signed browser-session
        // owner admission; no Host-only fallback is accepted.
        const rejected = connection.requestRejection({ headers: request.headers });
        if (rejected !== undefined) throw new HostEnrollmentError(rejected === 401 ? 'UNAUTHORIZED' : 'CSRF_REJECTED', 'owner browser admission rejected', rejected);
        // Exact same-origin browser policy, not just "the route is owner-only".
        if (request.headers.get('origin') !== ownerOrigin) throw new HostEnrollmentError('CSRF_REJECTED', 'Origin must equal the configured owner origin', 403);
        if ((request.headers.get('sec-fetch-site') ?? '').toLowerCase() !== 'same-origin') throw new HostEnrollmentError('CSRF_REJECTED', 'Sec-Fetch-Site must be same-origin', 403);
        const body = await readBoundedJson(request, MAX_BODY_BYTES);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HostEnrollmentError('BAD_BODY');
        const keys = Object.keys(body);
        for (const field of keys) if (!ALLOWED_BODY_KEYS.has(field)) throw new HostEnrollmentError('UNEXPECTED_FIELD', `unexpected field ${field}`);
        // Never spread the raw body across the trusted principal.
        const result = await startPairing({
          principal: { kind: 'owner' },
          authorization: body.authorization,
          pairCode: body.pairCode,
          hostBinding: body.hostBinding,
          expectedSpkiSha256: body.expectedSpkiSha256,
          expectedInstanceIds: body.expectedInstanceIds,
        });
        return Response.json(result, { status: 200, headers: { 'cache-control': 'no-store' } });
      } catch (error) {
        const code = error instanceof HostEnrollmentError ? error.code : 'ENROLLMENT_FAILED';
        return Response.json({ error: { code } }, { status: error instanceof HostEnrollmentError ? statusFor(error.code) : 400, headers: { 'cache-control': 'no-store' } });
      }
    },
  });

  return {
    route,
    startPairing,
    status,
    revoke,
    async dispose() { disposed = true; await unregister(); },
  };
}
