// Opt-in local TLS listener for the R8 panel credential server-to-server channel.
//
// This is a standalone module: it creates no listener unless enabled explicitly,
// binds only to loopback 127.0.0.1, requires an injected certificate/key fixture
// (no generation/bootstrap/tool installation), and forwards ONLY the exact panel
// server-to-server routes below to the existing narrow panel route handler.
// It never forwards generic admin/instance routes or browser/Origin requests.
//
// Wiring app/main is intentionally not done here; callers must opt in.
import { randomUUID } from 'node:crypto';

export const PANEL_LISTENER_HOST = '127.0.0.1';
export const PANEL_LISTENER_ROUTES = Object.freeze([
  Object.freeze({ method: 'POST', pattern: /^\/api\/v1\/auth\/panel-credential\/redeem$/ }),
  Object.freeze({ method: 'GET', pattern: /^\/api\/v1\/auth\/panel-credential\/me$/ }),
  Object.freeze({ method: 'GET', pattern: /^\/api\/v1\/panel\/meta$/ }),
  Object.freeze({ method: 'GET', pattern: /^\/api\/v1\/panel\/instances$/ }),
  Object.freeze({ method: 'GET', pattern: /^\/api\/v1\/panel\/instances\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/ }),
]);

export class PanelListenerError extends Error {
  constructor(code, message = code, status = 500) { super(message); this.name = 'PanelListenerError'; this.code = code; this.status = status; }
}

function sendJson(res, status, body, requestId) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': requestId });
  res.end(JSON.stringify(body));
}

function rejectForwarded(headers) {
  for (const name of Object.keys(headers)) {
    const normalized = name.toLowerCase();
    if (normalized.startsWith('x-forwarded-') || normalized === 'forwarded' || normalized === 'via' || normalized === 'x-real-ip') return true;
  }
  return false;
}

function rawHeaderCount(req, name) {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) count += 1;
  }
  return count;
}

/** Exact origin-form path only: no query/hash/authority, no dot or empty segments. */
function exactOriginFormPath(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return null;
  if (rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('\\')) return null;
  const segments = rawUrl.split('/').slice(1);
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return rawUrl;
}

/** GET bodies are refused; POST must use a declared, bounded content-length (no chunked). */
function strictBodyShape(req, maxBodyBytes) {
  const transferEncoding = String(req.headers['transfer-encoding'] ?? '').toLowerCase();
  const declaredHeader = req.headers['content-length'];
  if (transferEncoding !== '') return 400;
  if (req.method === 'GET') {
    if (declaredHeader !== undefined && Number(declaredHeader) > 0) return 400;
    return null;
  }
  if (declaredHeader === undefined) return 411;
  const declared = Number(declaredHeader);
  if (!Number.isInteger(declared) || declared < 0) return 400;
  if (declared > maxBodyBytes) return 413;
  return null;
}

function isAllowedRoute(method, pathname) {
  return PANEL_LISTENER_ROUTES.some((route) => route.method === method && route.pattern.test(pathname));
}

/**
 * @param {object} options
 * @param {boolean} [options.enabled=false] must be explicitly true to create a listener
 * @param {string|Buffer} options.cert injected PEM certificate (type-known fixture)
 * @param {string|Buffer} options.key injected PEM private key
 * @param {Function} options.panelRoutes existing narrow createPanelCredentialRoutes() handler
 * @param {number} [options.maxBodyBytes=65536]
 * @param {number} [options.requestTimeoutMs=10000]
 */
export function createPanelListener({ enabled = false, cert, key, panelRoutes, maxBodyBytes = 65536, requestTimeoutMs = 10000 } = {}) {
  if (enabled !== true) {
    return {
      enabled: false,
      listen: async () => { throw new PanelListenerError('LISTENER_DISABLED', 'panel listener is disabled'); },
      close: async () => {},
    };
  }
  if (typeof panelRoutes !== 'function') throw new PanelListenerError('BAD_HANDLER', 'narrow panel route handler is required', 500);
  if ((typeof cert !== 'string' && !Buffer.isBuffer(cert)) || (typeof key !== 'string' && !Buffer.isBuffer(key))) {
    throw new PanelListenerError('BAD_TLS_MATERIAL', 'injected cert/key is required', 500);
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 1024 * 1024) throw new PanelListenerError('BAD_LIMIT');
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 60000) throw new PanelListenerError('BAD_LIMIT');

  const https = process.getBuiltinModule('node:https');
  const server = https.createServer({ cert, key, minVersion: 'TLSv1.2' }, (req, res) => {
    const requestId = randomUUID();
    try {
      if (req.socket.remoteAddress !== PANEL_LISTENER_HOST) { sendJson(res, 403, { error: { code: 'NON_LOOPBACK_PEER', requestId } }, requestId); return; }
      if (rejectForwarded(req.headers)) { sendJson(res, 403, { error: { code: 'FORWARDED_HEADERS', requestId } }, requestId); return; }
      // Browser/Origin chrome is never accepted here; only server-to-server.
      const browserHeaders = Object.keys(req.headers).some((name) => {
        const normalized = name.toLowerCase();
        return normalized === 'origin' || normalized === 'referer' || normalized.startsWith('sec-fetch-');
      });
      if (browserHeaders) { sendJson(res, 403, { error: { code: 'BROWSER_REQUEST_REJECTED', requestId } }, requestId); return; }
      if (rawHeaderCount(req, 'host') !== 1 || rawHeaderCount(req, 'authorization') > 1 || rawHeaderCount(req, 'content-length') > 1) {
        sendJson(res, 403, { error: { code: 'DUPLICATE_HEADER', requestId } }, requestId); return;
      }
      const host = req.headers.host;
      const port = server.address()?.port;
      if (typeof host !== 'string' || port === undefined || host !== `${PANEL_LISTENER_HOST}:${port}`) {
        sendJson(res, 403, { error: { code: 'HOST_REJECTED', requestId } }, requestId); return;
      }
      const rawPath = exactOriginFormPath(req.url);
      if (rawPath === null) { sendJson(res, 400, { error: { code: 'BAD_URL', requestId } }, requestId); return; }
      if (!isAllowedRoute(req.method, rawPath)) { sendJson(res, 404, { error: { code: 'NOT_FOUND', requestId } }, requestId); return; }
      const bodyError = strictBodyShape(req, maxBodyBytes);
      if (bodyError !== null) { sendJson(res, bodyError, { error: { code: bodyError === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_BODY', requestId } }, requestId); return; }
      // Handler gets a URL object built only from the already exact-validated path;
      // no authority/dot-segment/query normalization is used for routing.
      const url = new URL(rawPath, `https://${PANEL_LISTENER_HOST}`);
      Promise.resolve(panelRoutes(req, res, url, requestId)).then((handled) => {
        if (handled === false && !res.headersSent) sendJson(res, 404, { error: { code: 'NOT_HANDLED', requestId } }, requestId);
      }).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: { code: 'PANEL_INTERNAL', requestId } }, requestId);
        else res.destroy();
      });
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: { code: 'PANEL_INTERNAL', requestId } }, requestId);
      else res.destroy();
    }
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;
  server.keepAliveTimeout = 1000;
  server.maxConnections = 16;

  return {
    enabled: true,
    async listen({ port = 0 } = {}) {
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new PanelListenerError('BAD_PORT');
      await new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ host: PANEL_LISTENER_HOST, port });
      });
      const address = server.address();
      return { host: PANEL_LISTENER_HOST, port: address.port };
    },
    async close() {
      if (!server.listening) return;
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
    },
  };
}
