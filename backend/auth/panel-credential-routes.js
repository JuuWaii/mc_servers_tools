// R8 local DSH panel credential HTTP boundary (backend-only; no DSH profile/preview).
//
// Routing layers:
// - /api/v1/auth/panel-credential/mint|list|revoke: static local admin Bearer only;
//   browser-origin transport gate. No normal session fallback.
// - /api/v1/auth/panel-credential/redeem: loopback server-to-server, code+binding only;
//   no admin/account auth, no Origin.
// - /api/v1/auth/panel-credential/me + /api/v1/panel/*: panel:read bearer only,
//   sanitized projections; never the regular /instances views (absolute paths).
import { PanelCredentialError, assertLocalTransport, LOCAL_BACKEND_SOCKET } from './panel-credentials.js';

const MINT_PATH = '/api/v1/auth/panel-credential/mint';
const REDEEM_PATH = '/api/v1/auth/panel-credential/redeem';
const ME_PATH = '/api/v1/auth/panel-credential/me';
const REVOKE_PATH = '/api/v1/auth/panel-credential/revoke';
const PANEL_PREFIX = '/api/v1/panel/';
const AUTH_PREFIX = '/api/v1/auth/panel-credential/';

class RouteError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function bearer(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new RouteError(401, 'UNAUTHORIZED', 'Bearer token required');
  const token = header.slice('Bearer '.length).trim();
  if (token.length === 0) throw new RouteError(401, 'UNAUTHORIZED', 'Bearer token required');
  return token;
}

function send(res, status, body, requestId) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': requestId });
  res.end(JSON.stringify(body));
}
function fail(res, error, requestId) {
  if (error instanceof RouteError) { send(res, error.status, { error: { code: error.code, message: error.message, requestId } }, requestId); return; }
  if (error instanceof PanelCredentialError) { send(res, error.status, { error: { code: error.code, message: error.message, requestId } }, requestId); return; }
  // Unexpected backend errors may carry paths/stack/messages: never project them.
  send(res, 500, { error: { code: 'PANEL_INTERNAL', message: 'panel request failed', requestId } }, requestId);
}

function requireObject(body, allowedKeys) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new RouteError(400, 'BAD_BODY', 'JSON body must be an object');
  const keys = Object.keys(body);
  for (const key of keys) if (!allowedKeys.includes(key)) throw new RouteError(400, 'BAD_BODY', `unknown field ${key}`);
  return body;
}

async function readBody(req, maxBytes) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) throw new RouteError(400, 'BAD_CONTENT_TYPE', 'Content-Type must be application/json');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new RouteError(413, 'PAYLOAD_TOO_LARGE', 'body too large');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new RouteError(413, 'PAYLOAD_TOO_LARGE', 'body too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RouteError(400, 'BAD_JSON', 'invalid JSON'); }
}

function listeningOrigin(req) {
  const address = req.socket?.localAddress;
  const port = req.socket?.localPort;
  if (address !== LOCAL_BACKEND_SOCKET || !Number.isInteger(port)) throw new RouteError(403, 'NON_LOOPBACK_SOCKET', 'listener socket is not loopback 127.0.0.1');
  return `http://${address}:${port}`;
}

function assertLoopbackPeer(req) {
  if (req.socket?.remoteAddress !== LOCAL_BACKEND_SOCKET) throw new RouteError(403, 'NON_LOOPBACK_PEER', 'peer socket is not loopback 127.0.0.1');
}

function assertOrigin(req, configuredOrigin) { return assertLocalTransport({ operation: 'mint', headers: req.headers, remoteEnabled: false, configuredOrigin }); }
function assertServerToServer(req, configuredOrigin) { return assertLocalTransport({ operation: 'redeem', headers: req.headers, remoteEnabled: false, configuredOrigin }); }

/** Sanitized projection: explicit allowlist; no raw stateReason/logs/nested unknown keys. */
function sanitizeInstance(instance) {
  const metrics = instance.metrics ?? {};
  return {
    id: instance.id,
    name: instance.name,
    state: instance.state,
    mcVersion: instance.mcVersion,
    core: {
      type: instance.core?.type ?? null,
      version: instance.core?.version ?? null,
      loader: instance.core?.loader ?? null,
      loaderVersion: instance.core?.loaderVersion ?? null,
    },
    java: instance.javaBinding ? {
      vendor: instance.javaBinding.vendor ?? null,
      version: instance.javaBinding.version ?? null,
      arch: instance.javaBinding.arch ?? null,
    } : null,
    port: Number.isInteger(instance.port) ? instance.port : null,
    players: null,
    metrics: {
      tps: null,
      mspt: null,
      tpsReason: typeof metrics.tpsReason === 'string' ? metrics.tpsReason : 'no-source',
      msptReason: typeof metrics.msptReason === 'string' ? metrics.msptReason : 'no-source',
    },
    updatedAtMs: Number.isInteger(instance.updatedAtMs) ? instance.updatedAtMs : null,
  };
}

/**
 * @param {object} options
 * @param {object} options.config
 * @param {object} options.tokenStore
 * @param {object} options.services  must include panelCredentials, instances, instanceService, processManager
 * @param {number} options.maxBodyBytes
 */
export function createPanelCredentialRoutes({ config, tokenStore, services, maxBodyBytes = 65536 }) {
  const enabled = config.panelCredentialsEnabled === true && config.remoteEnabled !== true && services.panelCredentials !== undefined;
  if (!enabled) return null;
  const panel = services.panelCredentials;

  function staticLocalAdmin(req) {
    const token = bearer(req);
    const session = tokenStore.verify(`Bearer ${token}`);
    if (session === null) throw new RouteError(401, 'UNAUTHORIZED', 'invalid local admin token');
    // Only the static local token. SessionStore marks it with clientName 'static-local'
    // and a derived sid_ session id; paired/remote sessions have an auth_session id and
    // a caller-supplied clientName, and are refused here.
    if (session.clientName !== 'static-local' || typeof session.sessionId !== 'string' || !session.sessionId.startsWith('sid_')) {
      throw new RouteError(403, 'LOCAL_ADMIN_REQUIRED', 'static local admin token required');
    }
    if (!tokenStore.hasScope(session, 'admin')) throw new RouteError(403, 'LOCAL_ADMIN_REQUIRED', 'admin scope required');
    return session;
  }

  function panelToken(req) {
    const token = bearer(req);
    try { return panel.verifyToken(token); } catch (error) { throw new RouteError(401, error.code ?? 'INVALID_TOKEN', 'panel token invalid'); }
  }

  function assertPanelInstances(tokenInfo, instanceId) {
    if (!tokenInfo.instanceIds.includes(instanceId)) throw new RouteError(403, 'INSTANCE_FORBIDDEN', 'instance is not in the panel credential scope');
  }

  return async function handlePanelRoutes(req, res, url, requestId = '') {
    const path = url.pathname;
    if (!path.startsWith(AUTH_PREFIX) && !path.startsWith(PANEL_PREFIX)) return false;
    try {
      const configuredOrigin = listeningOrigin(req);
      assertLoopbackPeer(req);
      const method = req.method;

      if (path === MINT_PATH && method === 'POST') {
        staticLocalAdmin(req);
        assertOrigin(req, configuredOrigin);
        const body = requireObject(await readBody(req, maxBodyBytes), ['instanceIds', 'ttlMs', 'hostBinding', 'ceremonyChallenge']);
        const result = panel.mint({
          actor: 'local-shell', sessionId: null,
          instanceIds: body.instanceIds,
          ttlMs: body.ttlMs,
          hostBinding: body.hostBinding,
          ceremonyChallenge: body.ceremonyChallenge,
        });
        send(res, 200, result, requestId);
        return true;
      }

      if (path === REDEEM_PATH && method === 'POST') {
        assertServerToServer(req, configuredOrigin);
        const body = requireObject(await readBody(req, maxBodyBytes), ['code', 'hostBinding', 'ceremonyChallenge']);
        const result = panel.redeem({
          code: body.code, hostBinding: body.hostBinding, ceremonyChallenge: body.ceremonyChallenge,
          rateLimitKey: 'loopback-redeem',
        });
        send(res, 200, result, requestId);
        return true;
      }

      if (path === ME_PATH && method === 'GET') {
        assertServerToServer(req, configuredOrigin);
        const tokenInfo = panelToken(req);
        send(res, 200, tokenInfo, requestId);
        return true;
      }

      if (path === REVOKE_PATH && method === 'POST') {
        const session = staticLocalAdmin(req);
        assertOrigin(req, configuredOrigin);
        const body = requireObject(await readBody(req, maxBodyBytes), ['credentialId']);
        const result = panel.revoke({ credentialId: body.credentialId, reason: 'local-admin', actor: session.actor });
        send(res, 200, result, requestId);
        return true;
      }

      if (path === '/api/v1/panel/meta' && method === 'GET') {
        assertServerToServer(req, configuredOrigin);
        const tokenInfo = panelToken(req);
        send(res, 200, {
          version: config.version,
          panel: {
            credentialClass: tokenInfo.credentialClass,
            scopes: tokenInfo.scopes,
            instanceIds: tokenInfo.instanceIds,
            expiresAtMs: tokenInfo.expiresAtMs,
          },
          capabilities: { instances: true, logs: false, metrics: true },
        }, requestId);
        return true;
      }

      if (path === '/api/v1/panel/instances' && method === 'GET') {
        assertServerToServer(req, configuredOrigin);
        const tokenInfo = panelToken(req);
        const items = [];
        for (const instanceId of tokenInfo.instanceIds) {
          const raw = services.instances.get(instanceId);
          if (raw === undefined || raw.deletedAtMs) continue;
          items.push(sanitizeInstance(services.instanceService.view(raw)));
        }
        send(res, 200, { items }, requestId);
        return true;
      }

      const detail = path.match(/^\/api\/v1\/panel\/instances\/([^/]+)$/);
      if (detail && method === 'GET') {
        assertServerToServer(req, configuredOrigin);
        const tokenInfo = panelToken(req);
        assertPanelInstances(tokenInfo, detail[1]);
        const raw = services.instances.get(detail[1]);
        if (raw === undefined || raw.deletedAtMs) throw new RouteError(404, 'NOT_FOUND', 'instance not found');
        send(res, 200, sanitizeInstance(services.instanceService.view(raw)), requestId);
        return true;
      }

      if (path.startsWith(AUTH_PREFIX) || path.startsWith(PANEL_PREFIX)) throw new RouteError(404, 'NOT_FOUND', 'unknown panel route');
      return false;
    } catch (error) {
      fail(res, error, requestId);
      return true;
    }
  };
}
