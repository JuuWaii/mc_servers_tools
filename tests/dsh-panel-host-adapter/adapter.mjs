// Detached DSH Host adapter for local panel credentials (task-49).
//
// This is a reusable library, not a mounted plugin: it takes injected DSH services
// (credentials/connection/webServer) and a fetch implementation. It never installs,
// never touches the profile, and never reads DSH account credentials.
//
// Evidence (installed docs/source):
// - dsh-doc references/configuration.md: a binding-flow token is stored as a
//   `ctx.credentials.modifyRecord()` record, never configuration.
// - Cordis Inspect credentials: readRecord/modifyRecord/deleteRecord are the record
//   half; modifyRecord is the only write path; GrantRecord payload is opaque.
// - connection/webServer contracts: owner-only exact routes; admit/requestRejection/
//   allowsRemoteAuthorities/getOrigin exist, browserPeer is a shared owner peer and
//   cannot prove "local browser" by itself.

export const PANEL_GRANT_KEY = 'mc-tools/panel-grant';
export const PANEL_CREDENTIAL_CLASS = 'panel:read';
export const PANEL_TOKEN_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PORT_RE = /^\d{1,5}$/;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_STRING = 256;
const ALLOWED_PATHS = Object.freeze([
  /^\/api\/v1\/panel\/meta$/,
  /^\/api\/v1\/panel\/instances$/,
  /^\/api\/v1\/panel\/instances\/[0-9a-f-]{36}$/i,
]);
const FORWARDED_PREFIX = 'x-forwarded-';

export class PanelAdapterError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'PanelAdapterError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, status = 400) { throw new PanelAdapterError(code, status); }

/** Canonical source: http://127.0.0.1:<explicit private port>, no path/query/creds. */
export function assertCanonicalBackendUrl(value) {
  if (typeof value !== 'string' || value.length === 0) fail('BAD_BACKEND_URL');
  // Textual form only: reject 127.1, hex/octal hosts, leading-zero or omitted ports,
  // credentials, paths, query, hash BEFORE URL normalization can hide them.
  const textual = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/?$/.exec(value);
  if (textual === null) {
    if (!value.startsWith('http://')) fail('BAD_BACKEND_SCHEME');
    fail('BAD_BACKEND_URL');
  }
  const port = Number(textual[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('BAD_BACKEND_PORT');
  const url = new URL(value);
  if (url.hostname !== '127.0.0.1' || url.port !== String(port)) fail('BAD_BACKEND_HOST');
  return `http://127.0.0.1:${port}`;
}

/** Strict canonical lowercase UUID textual form (no shorthand/uppercase). */
export function assertCanonicalUuid(value) {
  if (typeof value !== 'string' || !UUID_RE.test(value) || value !== value.toLowerCase()) fail('BAD_INSTANCE_ID');
  return value;
}

function headerValue(headers, name) {
  if (headers === undefined || headers === null) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? value.join(', ') : value === undefined ? undefined : String(value);
  }
  return undefined;
}

function hasForwarded(headers) {
  if (headers === undefined || headers === null) return false;
  const entries = typeof headers.entries === 'function' ? [...headers.entries()] : Object.entries(headers);
  return entries.some(([name]) => {
    const normalized = String(name).toLowerCase();
    return normalized === 'forwarded' || normalized === 'via' || normalized === 'x-real-ip' || normalized.startsWith(FORWARDED_PREFIX);
  });
}

/**
 * Prove the request is from the local owner using only previously inspected APIs.
 * Missing capabilities or a shared browser peer are NOT treated as proof.
 * @param {{connection: object, webServer: object, request: object, operation: 'browser'|'server'}} input
 */
export function assertOwnerLocalTransport({ connection, webServer, request, operation }) {
  if (connection === undefined || webServer === undefined) fail('TRANSPORT_UNVERIFIED', 503);
  if (typeof connection.requestRejection !== 'function' || typeof connection.admit !== 'function' || typeof webServer.getOrigin !== 'function') {
    fail('TRANSPORT_UNVERIFIED', 503);
  }
  if (connection.allowsRemoteAuthorities !== false) fail('REMOTE_UNVERIFIED', 503);
  const origin = assertCanonicalBackendUrl(webServer.getOrigin());
  const headers = request?.headers ?? {};
  if (hasForwarded(headers)) fail('FORWARDED_HEADERS', 403);
  const host = headerValue(headers, 'host');
  const expectedHost = origin.replace('http://', '');
  if (host !== expectedHost) fail('HOST_MISMATCH', 403);
  if (operation !== 'browser' && operation !== 'server') fail('BAD_OPERATION');
  const requestOrigin = headerValue(headers, 'origin');
  if (operation === 'browser') {
    if (requestOrigin === undefined) fail('BROWSER_ORIGIN_REQUIRED', 403);
    if (requestOrigin !== origin) fail('BROWSER_ORIGIN_MISMATCH', 403);
  } else if (requestOrigin !== undefined) {
    fail('SERVER_ORIGIN_FORBIDDEN', 403);
  }
  if (connection.requestRejection(request) !== undefined) fail('TRANSPORT_REJECTED', 401);
  const admission = connection.admit(request);
  if (admission === undefined || admission.peer === undefined) fail('TRANSPORT_REJECTED', admission?.rejection === 403 ? 403 : 401);
  if (admission.peer.principal?.kind !== 'owner') fail('NOT_OWNER', 403);
  return { ok: true, origin };
}

function boundedString(value) {
  if (typeof value !== 'string') return null;
  return value.length > MAX_STRING ? value.slice(0, MAX_STRING) : value;
}
function boundedArray(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50);
}

/** Strict allowlists: unknown backend fields never reach callers. */
export function projectMeta(value) {
  // canonical UUIDs only (lowercase textual form)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('BACKEND_INVALID');
  const panel = value.panel;
  if (panel === null || typeof panel !== 'object' || Array.isArray(panel)) fail('BACKEND_INVALID');
  return {
    version: boundedString(value.version),
    panel: {
      credentialClass: panel.credentialClass === PANEL_CREDENTIAL_CLASS ? PANEL_CREDENTIAL_CLASS : null,
      scopes: boundedArray(panel.scopes).filter((scope) => scope === 'panel:read'),
      instanceIds: boundedArray(panel.instanceIds).filter((id) => typeof id === 'string' && UUID_RE.test(id) && id === id.toLowerCase()),
      expiresAtMs: Number.isInteger(panel.expiresAtMs) ? panel.expiresAtMs : null,
    },
    capabilities: { instances: true, logs: false, metrics: true },
  };
}

export function projectInstance(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('BACKEND_INVALID');
  const core = value.core ?? {};
  const java = value.java ?? null;
  const metrics = value.metrics ?? {};
  return {
    id: typeof value.id === 'string' && UUID_RE.test(value.id) && value.id === value.id.toLowerCase() ? value.id : null,
    name: boundedString(value.name),
    state: boundedString(value.state),
    mcVersion: boundedString(value.mcVersion),
    core: {
      type: boundedString(core.type),
      version: boundedString(core.version),
      loader: boundedString(core.loader),
      loaderVersion: boundedString(core.loaderVersion),
    },
    java: java === null ? null : {
      vendor: boundedString(java.vendor),
      version: boundedString(java.version),
      arch: boundedString(java.arch),
    },
    port: Number.isInteger(value.port) ? value.port : null,
    players: null,
    metrics: {
      tps: null,
      mspt: null,
      tpsReason: boundedString(metrics.tpsReason) ?? 'no-source',
      msptReason: boundedString(metrics.msptReason) ?? 'no-source',
    },
    updatedAtMs: Number.isInteger(value.updatedAtMs) ? value.updatedAtMs : null,
  };
}

/**
 * @param {object} options
 * @param {object} options.credentials  DSH ctx.credentials-like service
 * @param {string} options.backendUrl
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {{info?: Function, warn?: Function}|null} [options.logger]  receives code-only messages
 * @param {() => number} [options.now]
 */
export function createPanelHostAdapter({ credentials, backendUrl, fetchImpl = globalThis.fetch, timeoutMs = 5000, logger = null, now = () => Date.now() } = {}) {
  if (credentials === undefined || typeof credentials.readRecord !== 'function' || typeof credentials.modifyRecord !== 'function' || typeof credentials.deleteRecord !== 'function') {
    throw new TypeError('credentials with readRecord/modifyRecord/deleteRecord is required');
  }
  const baseUrl = assertCanonicalBackendUrl(backendUrl);
  const timeout = Math.max(100, Math.min(30000, Number(timeoutMs) || 5000));

  function log(code) {
    if (logger === null) return;
    try { (code === 'warn' ? logger.warn : logger.info)?.({ code }); } catch { /* logging must not change outcome */ }
  }

  function validateGrant(grant) {
    if (grant === undefined) return null;
    if (grant?.kind !== 'grant') throw new PanelAdapterError('GRANT_CORRUPT', 503);
    const payload = grant.payload;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new PanelAdapterError('GRANT_CORRUPT', 503);
    if (payload.version !== 1) throw new PanelAdapterError('GRANT_CORRUPT', 503);
    if (typeof payload.token !== 'string' || !PANEL_TOKEN_RE.test(payload.token)) throw new PanelAdapterError('GRANT_CORRUPT', 503);
    if (payload.credentialClass !== PANEL_CREDENTIAL_CLASS) throw new PanelAdapterError('GRANT_CORRUPT', 503);
    if (typeof payload.backendOrigin !== 'string' || payload.backendOrigin !== baseUrl) throw new PanelAdapterError('GRANT_ORIGIN_MISMATCH', 403);
    if (!Number.isInteger(payload.expiresAtMs) || payload.expiresAtMs <= now()) throw new PanelAdapterError('GRANT_EXPIRED', 401);
    if (!Array.isArray(payload.instanceIds) || payload.instanceIds.length === 0 || payload.instanceIds.length > 50) throw new PanelAdapterError('GRANT_CORRUPT', 503);
    for (const id of payload.instanceIds) if (!UUID_RE.test(id)) throw new PanelAdapterError('GRANT_CORRUPT', 503);
    return payload;
  }

  async function readGrant() {
    const record = await credentials.readRecord(PANEL_GRANT_KEY);
    return validateGrant(record);
  }

  async function saveGrant({ token, expiresAtMs, instanceIds, credentialClass = PANEL_CREDENTIAL_CLASS }) {
    if (typeof token !== 'string' || !PANEL_TOKEN_RE.test(token)) fail('BAD_TOKEN');
    if (!Number.isInteger(expiresAtMs) || expiresAtMs <= now()) fail('BAD_EXPIRY');
    if (!Array.isArray(instanceIds) || instanceIds.length === 0 || instanceIds.length > 50) fail('BAD_INSTANCE_IDS');
    for (const id of instanceIds) if (!UUID_RE.test(id)) fail('BAD_INSTANCE_IDS');
    if (credentialClass !== PANEL_CREDENTIAL_CLASS) fail('BAD_CREDENTIAL_CLASS');
    for (const id of instanceIds) assertCanonicalUuid(id);
    const payload = Object.freeze({ version: 1, token, expiresAtMs, instanceIds: Object.freeze([...instanceIds]), credentialClass, backendOrigin: baseUrl });
    const result = await credentials.modifyRecord(PANEL_GRANT_KEY, async (current) => {
      if (current !== undefined && current?.kind !== 'grant') throw new PanelAdapterError('GRANT_CONFLICT', 409);
      return Object.freeze({ kind: 'grant', payload });
    });
    if (result === undefined || result.kind !== 'grant') throw new PanelAdapterError('GRANT_WRITE_FAILED', 503);
    log('info');
    return { configured: true, credentialClass: PANEL_CREDENTIAL_CLASS, expiresAtMs, instanceCount: instanceIds.length };
  }

  async function clearGrant() {
    await credentials.deleteRecord(PANEL_GRANT_KEY);
    log('info');
    return { configured: false };
  }

  async function publicState() {
    const record = await credentials.readRecord(PANEL_GRANT_KEY);
    if (record === undefined) return { configured: false };
    try {
      const grant = validateGrant(record);
      return { configured: true, credentialClass: grant.credentialClass, expiresAtMs: grant.expiresAtMs, instanceCount: grant.instanceIds.length };
    } catch (error) {
      return { configured: true, error: error.code ?? 'GRANT_CORRUPT' };
    }
  }

  function allowedPath(path) { return ALLOWED_PATHS.some((pattern) => pattern.test(path)); }

  async function readBodyCapped(response, fetchSignal, maxBytes, label) {
    if (response.body === null) fail(label, 502);
    const reader = response.body.getReader();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const signal = AbortSignal.any([fetchSignal, controller.signal]);
    const chunks = [];
    let total = 0;
    const abortPromise = new Promise((_, reject) => {
      const onAbort = () => reject(new PanelAdapterError('BACKEND_BODY_TIMEOUT', 502));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      for (;;) {
        if (signal.aborted) throw new PanelAdapterError('BACKEND_BODY_TIMEOUT', 502);
        const { done, value } = await Promise.race([reader.read(), abortPromise]);
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PanelAdapterError('BACKEND_TOO_LARGE', 502);
        }
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      if (error instanceof PanelAdapterError) throw error;
      if (signal.aborted) throw new PanelAdapterError('BACKEND_BODY_TIMEOUT', 502);
      throw new PanelAdapterError('BACKEND_UNREACHABLE', 502);
    } finally {
      clearTimeout(timer);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function requestJson(path, { requiredInstanceId } = {}) {
    if (!allowedPath(path)) throw new PanelAdapterError('PATH_NOT_ALLOWED', 400);
    const grant = await readGrant();
    if (grant === null) throw new PanelAdapterError('NOT_CONFIGURED', 503);
    if (requiredInstanceId !== undefined) {
      assertCanonicalUuid(requiredInstanceId);
      if (!grant.instanceIds.includes(requiredInstanceId)) throw new PanelAdapterError('INSTANCE_FORBIDDEN', 403);
    }
    const timeoutSignal = AbortSignal.timeout(timeout);
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'GET',
        redirect: 'error',
        headers: { accept: 'application/json', authorization: `Bearer ${grant.token}` },
        signal: timeoutSignal,
      });
    } catch {
      throw new PanelAdapterError('BACKEND_UNREACHABLE', 502);
    }
    if (response.status >= 300 && response.status < 400) throw new PanelAdapterError('BACKEND_REDIRECT', 502);
    if (!response.ok) {
      let code = `BACKEND_${response.status}`;
      try {
        const text = await readBodyCapped(response, timeoutSignal, 8192, 'BACKEND_INVALID');
        const body = JSON.parse(text);
        if (typeof body?.error?.code === 'string' && /^[A-Z0-9_]+$/.test(body.error.code)) code = body.error.code;
      } catch (error) {
        if (error instanceof PanelAdapterError && error.code === 'BACKEND_TOO_LARGE') code = 'BACKEND_TOO_LARGE';
      }
      throw new PanelAdapterError(code, response.status === 401 ? 401 : response.status === 403 ? 403 : 502);
    }
    const text = await readBodyCapped(response, timeoutSignal, MAX_BODY_BYTES, 'BACKEND_INVALID');
    let body;
    try { body = JSON.parse(text); } catch { throw new PanelAdapterError('BACKEND_INVALID', 502); }
    return body;
  }

  return {
    backendUrl: baseUrl,
    saveGrant,
    clearGrant,
    readGrant,
    publicState,
    async meta() { const body = await requestJson('/api/v1/panel/meta'); return projectMeta(body); },
    async listInstances() {
      const grant = await readGrant();
      if (grant === null) throw new PanelAdapterError('NOT_CONFIGURED', 503);
      const body = await requestJson('/api/v1/panel/instances');
      if (!Array.isArray(body?.items)) throw new PanelAdapterError('BACKEND_INVALID', 502);
      const allowed = new Set(grant.instanceIds);
      const items = body.items
        .filter((item) => typeof item?.id === 'string' && item.id === item.id.toLowerCase() && allowed.has(item.id))
        .slice(0, 200)
        .map(projectInstance);
      return { items };
    },
    async getInstance(instanceId) {
      if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) throw new PanelAdapterError('BAD_INSTANCE_ID', 400);
      const body = await requestJson(`/api/v1/panel/instances/${assertCanonicalUuid(instanceId)}`, { requiredInstanceId: instanceId });
      return projectInstance(body);
    },
  };
}
