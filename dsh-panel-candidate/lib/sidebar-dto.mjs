// R8 shortest versioned adapter: detached panel grant -> existing sidebar DTO GETs.
// Candidate only; NOT imported by dsh-bundle/index.js. Reads the new GrantRecord
// through the exact branded key, uses the detached pinned transport, and serves
// only GET /api/mc-tools/instances and /api/mc-tools/meta with bounded, typed
// projections. Token moves only credentials -> pinned Authorization header.
export const SIDEBAR_DTO_SCHEMA = 'mc-tools/sidebar-dto@1';
export const SIDEBAR_INSTANCES_PATH = '/api/mc-tools/instances';
export const SIDEBAR_META_PATH = '/api/mc-tools/meta';
export const PANEL_GRANT_KEY = 'mc-tools-candidate/panel-grant';
const ROUTE_RE = /^\/api\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
export const DSH_FETCH_ORIGIN = 'http://dsh.internal';
const FORWARDING_HEADERS = Object.freeze(['forwarded', 'via', 'proxy-connection', 'x-forwarded-for', 'x-real-ip']);
const ORIGIN_RE = /^https?:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/;
const BACKEND_ORIGIN_RE = /^https:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/;
const KEY_RE = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const PIN_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATE_VALUES = new Set(['stopped', 'installing', 'running', 'starting', 'stopping', 'unknown']);
const CORE_TYPE_RE = /^[a-z0-9-]{1,32}$/;
const VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const TEXT_RE = /^[^\u0000-\u001f\u007f]{1,80}$/;
const REASON_VALUES = new Set(['no-source']);
const MAX_BODY = 1024 * 1024;
const MAX_IDS = 50;
const SAFE_ERRORS = new Set(['NOT_CONFIGURED', 'GRANT_INVALID', 'GRANT_EXPIRED', 'BACKEND_STATUS', 'BACKEND_INVALID', 'BACKEND_TOO_LARGE', 'DISPOSED', 'OWNER_ORIGIN_MISMATCH', 'OWNER_HOST_MISMATCH', 'FORWARDED_HEADERS_REJECTED', 'REMOTE_AUTHORITIES_NOT_SUPPORTED', 'CSRF_REJECTED', 'UNAUTHORIZED', 'BAD_REQUEST']);

export class SidebarDtoError extends Error {
  constructor(code, message = code, status = 502) { super(message); this.name = 'SidebarDtoError'; this.code = code; this.status = status; }
}
function normalizeOwnerOrigin(value) {
  if (typeof value !== 'string' || !ORIGIN_RE.test(value)) throw new SidebarDtoError('BAD_OWNER_ORIGIN', 'bad owner origin', 500);
  return value.replace(/\/$/, '');
}
function normalizeBackendOrigin(value) { if (typeof value !== 'string' || !BACKEND_ORIGIN_RE.test(value)) throw new SidebarDtoError('BAD_BACKEND_ORIGIN', 'bad backend origin', 500); return value.replace(/\/$/, ''); }
function normalizeKey(value) { if (typeof value !== 'string' || value !== PANEL_GRANT_KEY || !KEY_RE.test(value)) throw new SidebarDtoError('BAD_GRANT_KEY', 'bad grant key', 500); return value; }
function normalizePin(value) { if (typeof value !== 'string' || !PIN_RE.test(value)) throw new SidebarDtoError('BAD_FINGERPRINT', 'bad fingerprint', 500); return value; }
function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } }); }
function fail(error) {
  const known = error instanceof SidebarDtoError && SAFE_ERRORS.has(error.code);
  const code = known ? error.code : 'SIDEBAR_DTO_FAILED';
  return json({ error: { code } }, known && [503, 403, 401].includes(error.status) ? error.status : 502);
}
function boundedText(value, pattern = TEXT_RE) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new SidebarDtoError('BACKEND_INVALID');
  return value;
}
function boundedEnum(value, allowed) { if (typeof value !== 'string' || !allowed.has(value)) throw new SidebarDtoError('BACKEND_INVALID'); return value; }
function projectInstance(value, allowedIds) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new SidebarDtoError('BACKEND_INVALID');
  if (typeof value.id !== 'string' || !UUID_RE.test(value.id) || value.id !== value.id.toLowerCase() || !allowedIds.has(value.id)) {
    throw new SidebarDtoError('BACKEND_INVALID'); // missing/out-of-set id rejects the whole packet
  }
  if (value.players !== null) throw new SidebarDtoError('BACKEND_INVALID');
  const core = value.core;
  if (core === null || typeof core !== 'object' || Array.isArray(core)) throw new SidebarDtoError('BACKEND_INVALID');
  const java = value.java;
  if (java !== null && (typeof java !== 'object' || Array.isArray(java))) throw new SidebarDtoError('BACKEND_INVALID');
  const metrics = value.metrics;
  if (metrics === null || typeof metrics !== 'object' || Array.isArray(metrics)) throw new SidebarDtoError('BACKEND_INVALID');
  if (metrics.tps !== null || metrics.mspt !== null) throw new SidebarDtoError('BACKEND_INVALID');
  if (!REASON_VALUES.has(metrics.tpsReason) || !REASON_VALUES.has(metrics.msptReason)) throw new SidebarDtoError('BACKEND_INVALID');
  const port = value.port === null ? null : (Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535 ? value.port : (() => { throw new SidebarDtoError('BACKEND_INVALID'); })());
  const updatedAtMs = value.updatedAtMs === null ? null : (Number.isInteger(value.updatedAtMs) ? value.updatedAtMs : (() => { throw new SidebarDtoError('BACKEND_INVALID'); })());
  return {
    id: value.id,
    name: boundedText(value.name),
    state: boundedEnum(value.state, STATE_VALUES),
    mcVersion: boundedText(value.mcVersion, VERSION_RE),
    core: {
      type: boundedText(core.type, CORE_TYPE_RE),
      version: core.version === null ? null : boundedText(core.version, VERSION_RE),
      loader: core.loader === null ? null : boundedText(core.loader, CORE_TYPE_RE),
      loaderVersion: core.loaderVersion === null ? null : boundedText(core.loaderVersion, VERSION_RE),
    },
    java: java === null ? null : {
      vendor: boundedText(java.vendor, CORE_TYPE_RE),
      version: boundedText(java.version, VERSION_RE),
      arch: boundedText(java.arch, CORE_TYPE_RE),
    },
    port,
    players: null,
    metrics: { tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source' },
    updatedAtMs,
  };
}
function assertGrant(payload, allowedIds) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new SidebarDtoError('GRANT_INVALID');
  if (payload.version !== 1) throw new SidebarDtoError('GRANT_INVALID');
  if (payload.credentialClass !== 'panel:read' || !Array.isArray(payload.scopes) || payload.scopes.length !== 1 || payload.scopes[0] !== 'panel:read') throw new SidebarDtoError('GRANT_INVALID');
  if (typeof payload.token !== 'string' || !TOKEN_RE.test(payload.token)) throw new SidebarDtoError('GRANT_INVALID');
  if (!Array.isArray(payload.allowedInstanceIds) || payload.allowedInstanceIds.length < 1 || payload.allowedInstanceIds.length > MAX_IDS) throw new SidebarDtoError('GRANT_INVALID');
  const seen = new Set();
  for (const id of payload.allowedInstanceIds) {
    if (typeof id !== 'string' || !UUID_RE.test(id) || id !== id.toLowerCase() || seen.has(id)) throw new SidebarDtoError('GRANT_INVALID');
    seen.add(id);
  }
  return payload;
}
/** Strict instances DTO shared by the sidebar route and the read diagnostic tool. */
export function buildSidebarInstancesDto(body, allowedIds) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new SidebarDtoError('BACKEND_INVALID');
  if (!Array.isArray(body.items) || body.items.length > MAX_IDS) throw new SidebarDtoError('BACKEND_INVALID');
  const items = body.items.map((item) => projectInstance(item, allowedIds));
  const ids = items.map((item) => item.id);
  if (new Set(ids).size !== ids.length) throw new SidebarDtoError('BACKEND_INVALID');
  return { schema: SIDEBAR_DTO_SCHEMA, items };
}

/** Strict meta DTO shared by the sidebar route and the read diagnostic tool. */
export function buildSidebarMetaDto(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new SidebarDtoError('BACKEND_INVALID');
  if (body.version !== null && typeof body.version !== 'string') throw new SidebarDtoError('BACKEND_INVALID');
  const version = typeof body.version === 'string' ? boundedText(body.version, VERSION_RE) : null;
  return {
    schema: SIDEBAR_DTO_SCHEMA,
    backend: { version, devBaseline: null, eulaStartGate: null, actions: null },
    console: { loopback: true, url: null },
    panel: { startRequiresLocalConsole: true },
  };
}

function decodeBackendJson(result) {
  if (result === null || typeof result !== 'object' || result.status !== 200 || typeof result.body !== 'string') throw new SidebarDtoError('BACKEND_STATUS');
  const contentType = String(result.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new SidebarDtoError('BACKEND_INVALID');
  if (Buffer.byteLength(result.body) > MAX_BODY) throw new SidebarDtoError('BACKEND_TOO_LARGE');
  let parsed;
  try { parsed = JSON.parse(result.body); } catch { throw new SidebarDtoError('BACKEND_INVALID'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SidebarDtoError('BACKEND_INVALID');
  return parsed;
}

/**
 * @param {object} options
 * @param {{fetch:{register:Function}}} options.connection exact owner-only Fetch registry
 * @param {{readRecord:Function}} options.credentials
 * @param {string} options.grantKey exact branded key `mc-tools-candidate/panel-grant`
 * @param {string} options.allowedOwnerOrigin exact owner UI origin for GETs
 * @param {string} options.backendOrigin config-owned https loopback origin
 * @param {string|Buffer|Array} options.ca explicit one-off CA
 * @param {string} options.expectedSpkiSha256 exact leaf pin
 * @param {Function} options.request pinned TLS transport (must honor maxResponseBytes)
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.clock]
 */
export function createSidebarDtoAdapter({ connection, credentials, grantKey = PANEL_GRANT_KEY, allowedOwnerOrigin, backendOrigin, ca, expectedSpkiSha256, request, instancesPath = SIDEBAR_INSTANCES_PATH, metaPath = SIDEBAR_META_PATH, timeoutMs = 5000, clock = () => Date.now() } = {}) {
  if (connection === undefined || typeof connection.fetch?.register !== 'function' || typeof connection.requestRejection !== 'function') throw new SidebarDtoError('BAD_CONNECTION', 'bad connection', 500);
  if (connection.allowsRemoteAuthorities !== false) throw new SidebarDtoError('REMOTE_AUTHORITIES_NOT_SUPPORTED', 'candidate requires loopback-only Connection (allowsRemoteAuthorities=false)', 500);
  if (credentials === undefined || typeof credentials.readRecord !== 'function') throw new SidebarDtoError('BAD_CREDENTIALS', 'bad credentials', 500);
  const key = normalizeKey(grantKey);
  const ownerOrigin = normalizeOwnerOrigin(allowedOwnerOrigin);
  const origin = normalizeBackendOrigin(backendOrigin);
  const pin = normalizePin(expectedSpkiSha256);
  if (ca === undefined || ca === null) throw new SidebarDtoError('BAD_CA', 'bad CA', 500);
  if (typeof request !== 'function') throw new SidebarDtoError('BAD_REQUEST', 'bad transport', 500);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new SidebarDtoError('BAD_TIMEOUT', 'bad timeout', 500);
  if (typeof instancesPath !== 'string' || !ROUTE_RE.test(instancesPath) || typeof metaPath !== 'string' || !ROUTE_RE.test(metaPath)) throw new SidebarDtoError('BAD_ROUTE', 'bad route', 500);
  let disposed = false;

  async function readBinding() {
    const record = await credentials.readRecord(key);
    if (record === undefined) throw new SidebarDtoError('NOT_CONFIGURED', 'not configured', 503);
    if (record?.kind !== 'grant' || record.payload === null || typeof record.payload !== 'object' || Array.isArray(record.payload)) throw new SidebarDtoError('GRANT_INVALID');
    const payload = assertGrant(record.payload);
    if (payload.backendOrigin !== origin || payload.leafSpkiSha256 !== pin) throw new SidebarDtoError('GRANT_INVALID');
    if (!Number.isInteger(payload.expiresAtMs) || payload.expiresAtMs <= clock()) throw new SidebarDtoError('GRANT_EXPIRED', 'grant expired', 502);
    return payload;
  }
  async function call(path, allowedIds) {
    const binding = await readBinding();
    const result = await request({
      expectedSpkiSha256: pin, ca, host: '127.0.0.1', port: Number(new URL(origin).port),
      path, method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${binding.token}` },
      timeoutMs, maxResponseBytes: MAX_BODY,
    });
    const body = decodeBackendJson(result);
    return { body, allowedIds };
  }
  function assertOwnerRequest(request) {
    // The Fetch bridge always uses this fixed sentinel origin; any other URL
    // origin is a direct/non-DSH caller and is rejected rather than trusted.
    const url = new URL(request.url);
    if (url.origin !== DSH_FETCH_ORIGIN) throw new SidebarDtoError('OWNER_ORIGIN_MISMATCH', 'only DSH exact Fetch sentinel origin is accepted', 403);
    // QA required independent exact Host check: a missing Origin cannot let
    // another loopback port (or a forwarding proxy) masquerade as this owner.
    const expectedHost = new URL(ownerOrigin).host;
    const hostHeader = request.headers.get('host');
    if (hostHeader === null || hostHeader.toLowerCase() !== expectedHost.toLowerCase()) {
      throw new SidebarDtoError('OWNER_HOST_MISMATCH', 'exact owner Host required', 403);
    }
    for (const name of request.headers.keys()) {
      if (name.startsWith('x-forwarded-') || FORWARDING_HEADERS.includes(name)) {
        throw new SidebarDtoError('FORWARDED_HEADERS_REJECTED', 'forwarding headers are not accepted', 403);
      }
    }
    // Authoritative owner-in-browser qualification: DSH's own Host/Origin fence
    // and signed browser-session authentication. This is not a Host-only fallback.
    const rejected = connection.requestRejection({ headers: request.headers });
    if (rejected !== undefined) throw new SidebarDtoError(rejected === 401 ? 'UNAUTHORIZED' : 'CSRF_REJECTED', 'owner browser admission rejected', rejected);
    const originHeader = request.headers.get('origin');
    if (originHeader !== null && originHeader !== ownerOrigin) throw new SidebarDtoError('CSRF_REJECTED', 'origin mismatch', 403);
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite !== null && fetchSite.toLowerCase() !== 'same-origin') throw new SidebarDtoError('CSRF_REJECTED', 'fetch site mismatch', 403);
  }
  async function handleInstances(request) {
    assertOwnerRequest(request);
    if (disposed) throw new SidebarDtoError('DISPOSED', 'disposed', 503);
    const binding = await readBinding();
    const allowedIds = new Set(binding.allowedInstanceIds);
    const { body } = await call('/api/v1/panel/instances', allowedIds);
    return json(buildSidebarInstancesDto(body, allowedIds));
  }
  async function handleMeta(request) {
    assertOwnerRequest(request);
    if (disposed) throw new SidebarDtoError('DISPOSED', 'disposed', 503);
    const { body } = await call('/api/v1/panel/meta', null);
    return json(buildSidebarMetaDto(body));
  }

  const routes = [];
  try {
    routes.push(connection.fetch.register({ path: instancesPath, methods: ['GET'], requestBody: 'buffered', fetch: async (request) => { try { return await handleInstances(request); } catch (error) { return fail(error); } } }));
    routes.push(connection.fetch.register({ path: metaPath, methods: ['GET'], requestBody: 'buffered', fetch: async (request) => { try { return await handleMeta(request); } catch (error) { return fail(error); } } }));
  } catch (error) {
    for (const unregister of routes) {
      try { const disposing = unregister(); if (disposing?.catch) void disposing.catch(() => {}); } catch { /* ignore */ }
    }
    throw error;
  }
  return {
    schema: SIDEBAR_DTO_SCHEMA,
    routes: [instancesPath, metaPath],
    async dispose() { disposed = true; for (const unregister of routes) await unregister(); },
  };
}
