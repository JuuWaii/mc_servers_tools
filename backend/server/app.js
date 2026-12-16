// HTTP app: /api/v1 REST + SSE + /app static hosting (optional).
// Loopback only. Host/Origin checks, body limits, security headers, auth
// failure rate limiting, per-session instance ACL and bounded SSE are baseline.
import { createHash } from 'node:crypto';
import { summarizeDownloads } from './download-summary.js';
import { staticEncoding } from './static-encoding.js';
import { pinKitChecker, pinKitDownloader, checkKitBuild, kitModsAvailable, kitCheckerBytes } from './kit-checker.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERRORS, ApiError, errorBody } from '../core/errors.js';
import { managedLoaderChoices } from '../runtime/managed-loader-spec.js';
import { startClone, lookupClone, managedLoaderCloneAvailable } from '../runtime/instance-clone.js';
import { isUuid, uuidv4 } from '../core/ids.js';
import { DEFAULT_HTTP_TIMEOUTS } from '../core/config.js';
import { isPortAvailable, resolveInside, resolveWorldRoot } from '../runtime/isolation.js';
import { dispatchModule } from './modules.js';
import { buildStartupEligibility } from '../runtime/startup-eligibility.js';
import { buildMigrationPublicationStatus } from '../runtime/migration-publication-status.js';
import { CORE_LIBRARY_OPERATION, JAVA_LIBRARY_OPERATION, JAVA_PROVISION_OPERATION } from '../runtime/operations.js';
import { marketplaceRecoveryScope } from '../sources/marketplace-attempts.mjs';
import { isReconnectKind } from '../sources/transfer-checkpoint.mjs';
import { numberWaitingTransfers, prioritizeTransfer } from '../sources/operations.mjs';
import { assertWatchTransport, canManageWatch, handleWatch, isLocalStaticAdmin, readGuestJson } from '../auth/watch-routes.js';
import { playerActionCommand } from '../runtime/minecraft-player-roster.js';
import { aiProviderConfigured } from '../ai/provider-settings.mjs';

// Node 22's ESM namespace eagerly reads http.WebSocket and its event classes,
// loading the Undici client even for a server that only uses HTTP and SSE.
const { createServer } = process.getBuiltinModule('node:http');

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const STATIC_DIR = fileURLToPath(new URL('../../frontend/dist', import.meta.url));
const PLAYER_FRAME = '/app/player-mods.html';
const PLAYER_TOOL = 'BlockIsle-Mods.html';
const OFFLINE_CHECKER = 'BlockIsle-Check.html';
const PLAYER_LIMITS = "connect-src https://cdn.modrinth.com/data/; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
const PLAYER_POLICY = "sandbox allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'none'; " + PLAYER_LIMITS;
const FRAME_POLICY = "sandbox allow-scripts allow-downloads; frame-ancestors 'self'; frame-src 'none'; " + PLAYER_LIMITS;
const CONSOLE_POLICY = "default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'";
// WebKit checks the child's ZIP download against its parent's frame-src.
// Grant blob: only to the dedicated receiver, never to the console or child.
const RECEIVE_POLICY = CONSOLE_POLICY + "; worker-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'";
const GUEST_POLICIES = new Map([
  [PLAYER_FRAME, FRAME_POLICY],
  ['/app/player-receive.html', RECEIVE_POLICY],
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export function createApp({ config, bus, services, tokenStore, logger = console, staticDir = STATIC_DIR }) {
  const limits = config.limits;
  if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new TypeError('HTTP app requires a limits configuration object');
  }
  const state = { port: config.port || null };
  // Sequence numbers are local to this daemon. A busy new process can
  // already have reached the previous number by the time a client returns.
  const streamEpoch = uuidv4();
  function previousStream(req) {
    const epoch = req.headers['x-blockisle-event-epoch'];
    return isUuid(epoch) && epoch !== streamEpoch;
  }
  const { instances } = services;
  const staticIndex = path.join(staticDir, 'index.html');
  const hasAiRoutes = fs.existsSync(fileURLToPath(new URL('../ai/routes.mjs', import.meta.url)));
  let staticRoot;
  if (fs.existsSync(staticIndex)) {
    try { staticRoot = fs.realpathSync.native(staticDir); }
    catch { /* Optional build disappeared or is inaccessible. */ }
  }
  const hasStatic = staticRoot !== undefined;
  const kitChecker = hasStatic ? pinKitChecker(staticDir) : null;
  const kitDownloader = kitChecker && pinKitDownloader(staticDir);
  const authFailures = new Map();
  let coreVersions;
  let fabricServer;
  let prepareClientPack;
  let packShares;
  let discoverPack;
  let checkSource;
  async function loadClientPacks() {
    // Shared concurrency and per-instance exclusion for export, sharing and discovery.
    const { createClientPacks } = await import('../runtime/client-pack/service.js');
    return prepareClientPack ??= createClientPacks({ services, dataDir: config.dataDir });
  }
  const sse = { global: 0, perSession: new Map(), streams: new Map() };
  const panelEnabled = config.panelCredentialsEnabled === true && config.remoteEnabled !== true && services.panelCredentials !== undefined;
  const panelTlsOnly = config.panelTlsOnly === true;
  let panelRoutes;
  // When the production TLS panel listener is configured, the plaintext HTTP
  // surface is local-admin mint/revoke ONLY. Redeem/me/panel reads are TLS-only;
  // there is no plaintext fallback and no normal-session fallback.
  const PANEL_HTTP_ADMIN_PATHS = new Set([
    '/api/v1/auth/panel-credential/mint',
    '/api/v1/auth/panel-credential/revoke',
  ]);
  let activeRequests = 0;
  const server = createServer((req, res) => {
    if (services.isClosing?.()) {
      const requestId = uuidv4();
      sendJson(res, 503, { error: { code: 'DAEMON_CLOSING', message: '后台正在停止', requestId } }, requestId);
      return;
    }
    activeRequests++;
    handle(req, res).catch((error) => {
      const requestId = res.locals?.requestId ?? uuidv4();
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof ApiError) {
        sendJson(res, error.status, errorBody(error, requestId), requestId);
        return;
      }
      logger.error?.('[mc001] unhandled error', error);
      sendJson(res, 500, errorBody(ERRORS.INTERNAL(), requestId), requestId);
    }).finally(() => { activeRequests--; });
  });
  // Never assign an omitted/invalid value to Node's public timeout fields.
  // Its periodic connection scan forwards them to the native HTTP parser.
  for (const key of ['requestTimeoutMs', 'headersTimeoutMs', 'keepAliveTimeoutMs']) {
    const value = limits[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > 0x7fffffff)) {
      throw new TypeError(`Invalid HTTP timeout: ${key}`);
    }
  }
  const requestTimeout = limits.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUTS.requestTimeoutMs;
  const defaultHeadersTimeout = DEFAULT_HTTP_TIMEOUTS.headersTimeoutMs;
  const headersTimeout = limits.headersTimeoutMs ?? (requestTimeout === 0 ? defaultHeadersTimeout : Math.min(defaultHeadersTimeout, requestTimeout));
  if (requestTimeout > 0 && headersTimeout > requestTimeout) {
    throw new RangeError('headersTimeoutMs must not exceed requestTimeoutMs');
  }
  server.requestTimeout = requestTimeout;
  server.headersTimeout = headersTimeout;
  server.keepAliveTimeout = limits.keepAliveTimeoutMs ?? DEFAULT_HTTP_TIMEOUTS.keepAliveTimeoutMs;
  server.maxHeadersCount = 100;
  server.maxConnections = 128;
  server.on('listening', () => {
    state.port = server.address().port;
  });
  server.on('close', () => {
    services.maintenanceCountdown?.shutdown();
    packShares?.close();
    packShares = undefined;
    discoverPack = undefined;
  });

  async function handle(req, res) {
    securityHeaders(res);
    const url = parseUrl(req);
    const isWatch = url.pathname === '/api/v1/watch' || url.pathname.startsWith('/api/v1/watch/');
    const isPackShare = /^\/api\/v1\/(?:instances\/[^/]+\/)?pack-shares(?:\/|$)/.test(url.pathname);
    const isDiscovery = /^\/api\/v1\/instances\/[^/]+\/client-pack\/discover(?:\/|$)/.test(url.pathname);
    const isSourceCheck = url.pathname === '/api/v1/transfers/check-source';
    const bandwidthAction = /^\/api\/v1\/transfers\/[^/]+\/bandwidth-priority(?:\/|$)/.test(url.pathname);
    const localOnly = isDiscovery || isSourceCheck || bandwidthAction || url.pathname === '/api/v1/runtimes/rebind';
    const requestId = isWatch || isPackShare || isDiscovery || isSourceCheck ? uuidv4() : pickRequestId(req);
    res.locals = { requestId };
    res.setHeader('x-request-id', requestId);
    res.setHeader('x-api-version', '1');

    assertHost(req, state.port);
    const corsOrigin = allowedOrigin(req, config, state.port);
    if (req.headers.origin && corsOrigin === null) throw ERRORS.ORIGIN_REJECTED_ORIGIN();
    if (isWatch) assertWatchTransport(req, url, config);
    if (req.headers.origin && corsOrigin && !localOnly && !GUEST_POLICIES.has(req.url)) res.setHeader('access-control-allow-origin', corsOrigin);
    if (isPackShare) {
      if (!services.instances?.get || !config.dataDir) throw ERRORS.NOT_FOUND();
      if (!packShares) {
        const { createPackShareRoutes } = await import('../auth/pack-share-routes.js');
        if (res.destroyed) return;
        if (!server.listening) throw ERRORS.FORBIDDEN();
        packShares ??= createPackShareRoutes({ services, config, tokenStore, authenticate, loadClientPacks });
      }
      return packShares.handle(req, res, url, (status, body) => sendJson(res, status, body, requestId));
    }
    if (req.method === 'OPTIONS' && !localOnly && url.pathname.startsWith('/api/v1/')) {
      if (!config.remoteEnabled) throw ERRORS.METHOD_NOT_ALLOWED();
      res.writeHead(204, {
        'access-control-allow-origin': corsOrigin ?? req.headers.origin,
        'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type,if-match,x-request-id,idempotency-key',
        'access-control-expose-headers': 'x-request-id,retry-after',
        'access-control-max-age': '600',
        ...securityHeaderValues(),
      });
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(
        res,
        200,
        {
          ok: true,
          app: 'mc001-backend',
          version: config.version,
          uptimeMs: Math.round(process.uptime() * 1000),
          sqlite: 'experimental',
          nonce: config.shellNonce ?? null,
        },
        requestId,
      );
    }

    if (hasStatic && (url.pathname === '/app' || url.pathname.startsWith('/app/'))) {
      return serveStatic(req, res, url, staticRoot);
    }

    if (!url.pathname.startsWith('/api/v1/')) throw ERRORS.NOT_FOUND('未知资源');

    if (isWatch) {
      return handleWatch(req, url, { services, tokenStore, authenticate, config,
        send: (status, body) => sendJson(res, status, body, requestId) });
    }

    // Panel credential boundary runs before normal session auth so a panel token can
    // never fall back to, or be confused with, a regular scoped session.
    if (url.pathname === '/api/v1/auth/panel-credential' || url.pathname === '/api/v1/panel'
      || url.pathname.startsWith('/api/v1/auth/panel-credential/') || url.pathname.startsWith('/api/v1/panel/')) {
      if (!panelEnabled || (panelTlsOnly && !PANEL_HTTP_ADMIN_PATHS.has(url.pathname))) {
        throw ERRORS.NOT_FOUND('未知资源');
      }
      if (panelRoutes === undefined) {
        const { createPanelCredentialRoutes } = await import('../auth/panel-credential-routes.js');
        panelRoutes ??= createPanelCredentialRoutes({ config, tokenStore, services, maxBodyBytes: limits.maxBodyBytes });
      }
      if (!panelRoutes) throw ERRORS.NOT_FOUND('未知资源');
      const handled = await panelRoutes(req, res, url, requestId);
      if (handled) return;
      throw ERRORS.NOT_FOUND('未知资源');
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/pair') {
      if (!config.remoteEnabled) throw ERRORS.NOT_IMPLEMENTED('远程配对未启用（需 MC001_REMOTE=1）');
      if (typeof tokenStore.redeemPairingCode !== 'function') throw ERRORS.NOT_IMPLEMENTED('配对未配置');
      const body = await readJson(req, config.limits.maxBodyBytes);
      return sendJson(res, 200, { session: tokenStore.redeemPairingCode(body) }, requestId);
    }

    const session = authenticate(req, res);
    const parts = url.pathname.split('/').filter(Boolean); // api, v1, ...
    function authorizeBackupDownload(instanceId) {
      const current = authenticate(req);
      if (current.sessionId !== session.sessionId || services.isClosing?.()) throw ERRORS.FORBIDDEN();
      requireScope(current, 'read');
      requireInstanceAccess(current, instanceId);
    }
    if (isDiscovery) {
      // Do not resolve an instance or load the scanner for remote sessions.
      if (!isLocalStaticAdmin(req, session, tokenStore)) throw ERRORS.FORBIDDEN('仅本机管理员可识别手工模组。');
      if (!services.instances?.get || !config.dataDir) throw ERRORS.NOT_FOUND();
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      const id = parts[3];
      if (!isUuid(id) || id !== id.toLowerCase() || req.url !== '/api/v1/instances/' + id + '/client-pack/discover') {
        throw ERRORS.BAD_REQUEST();
      }
      if (!discoverPack) {
        const { withSlot } = await loadClientPacks();
        const { createDiscovery } = await import('../runtime/client-pack/discovery.js');
        if (res.destroyed) return;
        if (!server.listening) throw ERRORS.FORBIDDEN();
        discoverPack ??= createDiscovery({ services, config, tokenStore, withSlot, listening: () => server.listening });
      }
      const discovery = await discoverPack(req, res, id, session);
      if (!res.destroyed) return sendJson(res, 200, { discovery }, requestId);
      return;
    }
    if (url.pathname === '/api/v1/memory/preview') {
      const manager = services.processManager;
      const authorize = current => {
        if (current.sessionId !== session.sessionId || !canReadGlobalAdminData(current)) throw ERRORS.FORBIDDEN();
        if (!manager?.canPreviewMemory || manager !== services.processManager || services.isClosing?.()) {
          throw ERRORS.NOT_IMPLEMENTED();
        }
      };
      authorize(session);
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      if (req.url !== url.pathname || req.headers['content-encoding'] !== undefined) throw ERRORS.BAD_REQUEST();
      const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 2048, 2048));
      const ids = body.instanceIds;
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'instanceIds') ||
          !Array.isArray(ids) || ids.length < 1 || ids.length > 16 ||
          !ids.every(id => isUuid(id) && id === id.toLowerCase()) || new Set(ids).size !== ids.length) {
        throw ERRORS.BAD_REQUEST('请按预演顺序选择 1 到 16 个不同的实例。');
      }
      authorize(authenticate(req));
      const preview = manager.previewMemory(ids);
      authorize(authenticate(req));
      return sendJson(res, 200, preview, requestId);
    }
    if (parts[2] === 'instances' && parts[4] === 'join-check') {
      // Reject other transports and credentials before looking up an instance.
      const manager = services.processManager;
      const id = parts[3];
      if (!isLocalStaticAdmin(req, session, tokenStore)) throw ERRORS.FORBIDDEN('仅本机管理员可检查游戏连接。');
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      if (!isUuid(id) || req.url !== '/api/v1/instances/' + id + '/join-check' ||
          req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0 ||
          req.headers['content-encoding'] !== undefined || req.headers.range !== undefined) {
        throw ERRORS.BAD_REQUEST('连接检查不接受附加路径、参数或正文。');
      }
      if (typeof manager?.joinCheck !== 'function') throw ERRORS.NOT_FOUND();
      const authorized = () => {
        const current = tokenStore.verify(req.headers.authorization);
        return server.listening && !services.isClosing?.() && services.processManager === manager &&
          current?.sessionId === session.sessionId && isLocalStaticAdmin(req, current, tokenStore);
      };
      const check = await manager.joinCheck(id, authorized);
      if (res.destroyed) return;
      if (!authorized()) throw ERRORS.FORBIDDEN();
      return sendJson(res, 200, check, requestId);
    }
    if (parts[2] === 'instances' && parts[3]) {
      const raw = services.instances.get(parts[3]);
      if (!raw || raw.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/meta') {
      requireScope(session, 'read');
      const meta = metaBody(config, hasStatic, hasAiRoutes, services);
      if (kitChecker) meta.capabilities.clientPackKit = true;
      if (kitModsAvailable(kitChecker, kitDownloader)) meta.capabilities.clientPackKitMods = true;
      if (services.instances?.get && config.dataDir) meta.capabilities.clientPackReference = true;
      const canManagePackShares = services.instances?.get && config.dataDir && isLocalStaticAdmin(req, session, tokenStore);
      if (canManagePackShares) {
        meta.capabilities.macComponentAudit = true;
        meta.capabilities.clientPackReferenceShare = true;
        meta.capabilities.clientPackDiscovery = true;
      }
      if (services.processManager?.canPreviewMemory && canReadGlobalAdminData(session) && !services.isClosing?.()) {
        meta.capabilities.memoryPreview = true;
      }
      if (typeof services.processManager?.joinCheck === 'function' && isLocalStaticAdmin(req, session, tokenStore)) {
        meta.capabilities.joinCheck = true;
      }
      meta.capabilities.instances.create = session.instanceIds === null && tokenStore.hasScope(session, 'operate');
      const scope = services.marketplaceAttempts ? marketplaceRecoveryScope(session) : null;
      return sendJson(res, 200, { ...meta, canPrepareCore: tokenStore.hasScope(session, 'operate'),
        canOperateInstances: tokenStore.hasScope(session, 'operate'),
        canDeleteInstance: tokenStore.hasScope(session, 'admin'),
        canManageWatch: canManageWatch(req, session, tokenStore, services),
        ...(canManagePackShares ? { canManagePackShares: true } : {}),
        canRenameInstance: Boolean(services.instanceLocks && services.instanceService?.rename)
          && tokenStore.hasScope(session, 'operate'),
        localSession: session.clientName === 'static-local' && session.expiresAtMs === null
          && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress),
        canCloneInstance: Boolean(services.instanceLocks && services.operations && services.coreReceipts)
          && session.instanceIds === null && tokenStore.hasScope(session, 'operate') && tokenStore.hasScope(session, 'admin'),
        canDownloadCore: session.instanceIds === null && tokenStore.hasScope(session, 'admin') && tokenStore.hasScope(session, 'operate'),
        canInspectDownloadResources: Boolean(services.downloadManagement),
        ...(scope ? { marketplaceRecoveryScope: scope } : {}) }, requestId);
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/core-versions') {
      requireScope(session, 'read');
      const { createCoreVersionCatalog } = await import('../sources/core-versions.mjs');
      coreVersions ??= createCoreVersionCatalog();
      return sendJson(res, 200, await coreVersions(url.searchParams.get('source')), requestId);
    }

    if (url.pathname === '/api/v1/auth/pair/code' && req.method === 'POST') {
      requireScope(session, 'admin');
      if (!config.remoteEnabled) throw ERRORS.NOT_IMPLEMENTED('远程配对未启用');
      if (typeof tokenStore.createPairingCode !== 'function') throw ERRORS.NOT_IMPLEMENTED('配对未配置');
      const body = await readJson(req, config.limits.maxBodyBytes);
      return sendJson(res, 201, tokenStore.createPairingCode(body, { actor: session.actor }), requestId);
    }
    if (url.pathname === '/api/v1/auth/sessions' && req.method === 'GET') {
      requireScope(session, 'admin');
      return sendJson(res, 200, { items: tokenStore.listSessions ? tokenStore.listSessions() : [] }, requestId);
    }
    if (url.pathname === '/api/v1/auth/revoke' && req.method === 'POST') {
      requireScope(session, 'admin');
      const body = await readJson(req, config.limits.maxBodyBytes);
      if (!tokenStore.revokeSession) throw ERRORS.NOT_IMPLEMENTED('会话撤销未配置');
      const result = tokenStore.revokeSession(body.sessionId);
      sendJson(res, 200, result, requestId);
      if (result.revoked === true) closeSessionStreams(result.sessionId ?? body.sessionId);
      return undefined;
    }
    if (url.pathname === '/api/v1/audit' && req.method === 'GET') {
      requireScope(session, 'admin');
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50), 1), 200);
      const rows = services.audit.list({ limit });
      return sendJson(res, 200, { items: rows, nextCursor: null }, requestId);
    }
    if (url.pathname === '/api/v1/admin/shutdown') {
      return sendJson(res, 403, { error: { code: 'DESKTOP_CONTROL_REQUIRED', message: '请通过 macOS 菜单停止服务并退出', requestId } }, requestId);
    }
    if (url.pathname === '/api/v1/events') {
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      return streamEvents(req, res, url, session);
    }

    if (parts[2] === 'instances' && parts[4] === 'core') {
      if (parts[5] === 'fabric-server') {
        if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
        const instanceId = parts[3];
        const action = parts[6];
        if (!['plan', 'prepare'].includes(action) ||
            req.url !== '/api/v1/instances/' + instanceId + '/core/fabric-server/' + action) {
          throw ERRORS.BAD_REQUEST('请使用原版服务端准备入口，不要附加路径或参数。');
        }
        const sessionId = session.sessionId;
        const authorize = () => {
          const current = authenticate(req);
          if (current.sessionId !== sessionId) throw ERRORS.FORBIDDEN();
          requireScope(current, 'operate');
          requireInstanceAccess(current, instanceId);
        };
        authorize();
        const body = await readJson(req, 1024, true);
        if (!fabricServer) {
          const { createFabricServer } = await import('../sources/fabric-server.mjs');
          fabricServer ??= createFabricServer({ services, dataDir: config.dataDir });
        }
        const response = await fabricServer({ instanceId, action, sessionId, authorize, body });
        return sendJson(res, action === 'plan' ? 200 : 202, response, requestId);
      }
      const handled = await dispatchModule('sources', {
        req,
        res,
        url,
        session,
        parts,
        services,
        config,
        bus,
        requestId,
        readJson: (r) => readJson(r, config.limits.maxBodyBytes),
        sendJson: (r, status, body) => sendJson(r, status, body, requestId),
      });
      if (handled) return undefined;
    }
    const STORAGE_SUBROUTES = new Set(['backups', 'snapshots', 'worlds', 'reindex', 'restores', 'retention']);
    if (parts[2] === 'instances' && STORAGE_SUBROUTES.has(parts[4])) {
      if (!config.backupsEnabled) throw ERRORS.NOT_IMPLEMENTED('当前守护进程关闭了存档备份');
      // Canonical route stays /api/v1/instances/{id}/backups; storage's handler
      // is mounted under /api/v1/storage/*, so rewrite the view it receives.
      const storageUrl = new URL(url.toString());
      storageUrl.pathname = `/api/v1/storage${url.pathname.slice('/api/v1'.length)}`;
      const storageParts = ['api', 'v1', 'storage', ...parts.slice(2)];
      const handled = await dispatchModule('storage', {
        authorizeBackupDownload,
        authorizeScheduledCleanup() {
          const current = authenticate(req);
          if (current.sessionId !== session.sessionId || services.isClosing?.() || res.destroyed || req.aborted) {
            throw ERRORS.FORBIDDEN();
          }
          requireScope(current, 'read');
          requireScope(current, 'operate');
          requireInstanceAccess(current, parts[3]);
          const target = services.instances.get(parts[3]);
          if (!target || target.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
        },
        req,
        res,
        url: storageUrl,
        session,
        parts: storageParts,
        services,
        config,
        bus,
        requestId,
        readJson: (r) => readJson(r, config.limits.maxBodyBytes),
        sendJson: (r, status, body) => sendJson(r, status, body, requestId),
      });
      if (handled) return undefined;
    }
    if (parts[2] === 'instances' && parts[4] === 'components') {
      const authorizeComponent = (requireRead = false) => {
        const current = authenticate(req);
        if (current.sessionId !== session.sessionId) throw ERRORS.FORBIDDEN();
        if (requireRead) requireScope(current, 'read');
        requireScope(current, 'operate');
        requireInstanceAccess(current, parts[3]);
        return current;
      };
      const authorizeUpdate = () => authorizeComponent(true);
      if (parts.length === 6 && parts[5] === 'check-updates') {
        if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
        authorizeUpdate();
        const instanceId = parts[3];
        const body = await readJson(req, Math.min(config.limits.maxBodyBytes ?? 8192, 8192));
        if (req.url !== '/api/v1/instances/' + instanceId + '/components/check-updates' ||
            Object.keys(body).length !== 1 || !Object.hasOwn(body, 'componentIds')) {
          throw ERRORS.BAD_REQUEST('只接受已安装的组件 ID 列表。');
        }
        const { checkComponentUpdates } = await import('../components/updates.mjs');
        if (res.destroyed) return;
        const abort = new AbortController();
        const disconnect = () => abort.abort();
        res.once('close', disconnect);
        try {
          const updates = await checkComponentUpdates({ services, dataDir: config.dataDir, instanceId,
            componentIds: body.componentIds, signal: abort.signal, authorize: authorizeUpdate });
          if (!res.destroyed) return sendJson(res, 200, updates, requestId);
          return;
        } finally { res.off('close', disconnect); }
      }
      if (parts.length === 6 && ['fabric-audit', 'plugin-audit', 'forge-audit', 'mac-audit'].includes(parts[5])) {
        if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
        const instanceId = parts[3];
        const check = parts[5];
        const mac = check === 'mac-audit';
        const authorizeAudit = caller => {
          if (mac && (services.isClosing?.() || !isLocalStaticAdmin(req, caller, tokenStore))) {
            throw ERRORS.FORBIDDEN('仅本机管理员可检查 Mac 原生库。');
          }
        };
        requireScope(session, 'operate');
        requireInstanceAccess(session, instanceId);
        authorizeAudit(session);
        const invalid = () => ERRORS.BAD_REQUEST((mac ? 'Mac 架构' : check === 'plugin-audit' ? '插件' : '模组') + '检查只接受空对象，不能指定文件或路径。');
        const canonical = '/api/v1/instances/' + instanceId + '/components/' + check;
        if (url.search || (check !== 'fabric-audit' && req.url !== canonical)) throw invalid();
        const body = mac || check === 'forge-audit' ? await readGuestJson(req, 1024) : await readJson(req, 1024, check === 'plugin-audit');
        if (Object.keys(body).length) throw invalid();
        let inspect;
        if (mac) inspect = (await import('../components/component-audit-service.mjs')).auditMacInstance;
        else if (check === 'forge-audit') inspect = (await import('../components/forge-audit-service.mjs')).auditForgeInstance;
        else if (check === 'plugin-audit') inspect = (await import('../components/component-audit-service.mjs')).auditPluginInstance;
        else inspect = (await import('../components/fabric-audit-service.mjs')).auditFabricInstance;
        if (res.destroyed) return;
        authorizeAudit(authorizeComponent(mac));
        const abort = new AbortController();
        const disconnect = () => abort.abort();
        res.once('close', disconnect);
        try {
          const audit = await inspect(services, config.dataDir, instanceId, abort.signal);
          if (res.destroyed) return;
          authorizeAudit(authorizeComponent(mac));
          return sendJson(res, 200, { audit }, requestId);
        } finally {
          res.off('close', disconnect);
        }
      }
      const handled = await dispatchModule('components', {
        authorizeComponent,
        authorizeUpdate,
        req,
        res,
        url,
        session,
        parts,
        services,
        config,
        bus,
        requestId,
        readJson: (r) => readJson(r, config.limits.maxBodyBytes),
        sendJson: (r, status, body) => sendJson(r, status, body, requestId),
      });
      if (handled) return undefined;
    }
    if (parts[2] === 'instances') return handleInstances(req, res, url, session, parts, requestId);
    if (parts[2] === 'runtimes') return handleRuntimes(req, res, session, parts, requestId);
    if (parts[2] === 'transfers' && services.operations?.transfers) return handleTransfers(req, res, session, parts, requestId);
    if (parts[2] === 'operations') return handleOperations(req, res, session, parts, requestId);
    if (parts[2] === 'download-resources' && parts.length === 3 && services.downloadManagement) {
      const ref = Object.fromEntries(['kind', 'id', 'instanceId'].map(key => [key, url.searchParams.get(key)]));
      if (req.method === 'GET') return sendJson(res, 200, await services.downloadManagement.get(ref, session), requestId);
      if (req.method === 'PATCH' || req.method === 'DELETE') {
        const body = await readJson(req, config.limits.maxBodyBytes);
        const method = req.method === 'PATCH' ? 'annotate' : 'removeCache';
        return sendJson(res, 200, await services.downloadManagement[method](ref, body, session), requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    // Module routes: /api/v1/{storage|imports|sources|ai}/... (teammate modules).
    if (['storage', 'imports', 'sources', 'ai'].includes(parts[2])) {
      let authorizeOffline;
      if (parts[2] === 'sources' && parts[3] === 'core-library' && isLocalStaticAdmin(req, session, tokenStore)) {
        // The worker can outlive the HTTP connection. Establish transport once
        // here and recheck this same static credential at admission and commit.
        const header = req.headers.authorization;
        const sessionId = session.sessionId;
        authorizeOffline = () => {
          const live = tokenStore.staticStore?.verify(header) && tokenStore.verify(header);
          if (!live || live.sessionId !== sessionId || live.clientName !== 'static-local' || live.expiresAtMs !== null ||
              live.instanceIds !== null || !['read', 'operate', 'admin'].every(scope => tokenStore.hasScope(live, scope))) {
            throw ERRORS.FORBIDDEN('仅本机完整管理员可从资源库离线安装核心。');
          }
        };
      }
      const handled = await dispatchModule(parts[2], {
        authorizeBackupDownload: parts[2] === 'storage' ? authorizeBackupDownload : undefined,
        authorizeOffline,
        req,
        res,
        url,
        session,
        parts,
        services,
        config,
        bus,
        requestId,
        readJson: (r) => readJson(r, config.limits.maxBodyBytes),
        sendJson: (r, status, body) => sendJson(r, status, body, requestId),
      });
      if (handled) return undefined;
    }

    throw ERRORS.NOT_FOUND('未知资源');
  }

  async function handleInstances(req, res, url, session, parts, requestId) {
    requireScope(session, 'read');
    if (parts.length === 3) {
      if (req.method === 'GET') {
        const page = services.instanceService.list({
          limit: url.searchParams.get('limit') === null ? undefined : Number(url.searchParams.get('limit')),
          state: url.searchParams.get('state') ?? undefined,
          cursor: decodeCursor(url.searchParams.get('cursor')),
          allowedIds: session.instanceIds,
        });
        return sendJson(res, 200, { items: page.items, nextCursor: encodeCursor(page.nextCursor) }, requestId);
      }
      if (req.method === 'POST') {
        requireScope(session, 'operate');
        if (session.instanceIds) throw ERRORS.FORBIDDEN('实例限定会话无法创建新实例');
        const body = await readJson(req, config.limits.maxBodyBytes);
        const instance = await services.instanceService.createWithPort(body, { requestId, actor: session.actor });
        return sendJson(res, 201, { instance }, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    return handleInstance(req, res, url, session, parts, requestId);
  }

  async function migrationCommands(req, session, instanceId) {
    if (!services.migrationAccess) return services;
    const authorize = () => {
      const current = authenticate(req);
      if (current.sessionId !== session.sessionId || current.actor !== session.actor ||
          req.aborted || req.socket.destroyed || services.isClosing?.()) throw ERRORS.FORBIDDEN();
      requireScope(current, 'read');
      requireScope(current, 'operate');
      requireInstanceAccess(current, instanceId);
    };
    authorize();
    return services.migrationAccess.commands(authorize);
  }

  async function handleInstance(req, res, url, session, parts, requestId) {
    const instanceId = parts[3];
    if (parts.length === 4) {
      if (req.method === 'GET') {
        requireInstanceAccess(session, instanceId);
        const instance = services.instanceService.getOrThrow(instanceId);
        // Keep hints out of the shared instance projection (lists, writes and events).
        const exitDiagnosis = instance.state === 'crashed' && services.processManager?.exitDiagnosis?.(instance);
        const repairRevision = exitDiagnosis && tokenStore.hasScope(session, 'operate')
          ? services.processManager?.repairRevision?.(instance) : undefined;
        return sendJson(res, 200, { instance: exitDiagnosis ? { ...instance, exitDiagnosis, repairRevision } : instance }, requestId);
      }
      if (req.method === 'PATCH') {
        requireScope(session, 'operate');
        requireInstanceAccess(session, instanceId);
        if (!services.instanceLocks) throw ERRORS.LOCK_UNAVAILABLE();
        const body = await readJson(req, config.limits.maxBodyBytes);
        const instance = await services.instanceLocks.withLock(instanceId, { purpose: 'rename', waitMs: 0 },
          () => services.instanceService.rename(instanceId, body, req.headers['if-match'], { requestId, actor: session.actor }));
        return sendJson(res, 200, { instance }, requestId);
      }
      if (req.method === 'DELETE') {
        requireScope(session, 'admin');
        requireInstanceAccess(session, instanceId);
        const rawPurge = url.searchParams.get('purgeData');
        const remove = () => services.instanceService.delete(
          instanceId,
          { confirmName: url.searchParams.get('confirm'), purgeData: rawPurge === 'true' },
          { requestId, actor: session.actor },
        );
        const result = services.instanceLocks
          ? await services.instanceLocks.withLock(instanceId, { purpose: 'delete', operationId: `delete:${instanceId}` }, remove)
          : remove();
        services.processManager?.clearExitDiagnosis?.(instanceId);
        packShares?.forget(instanceId);
        return sendJson(res, 200, result, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 5 && parts[4] === 'clone') {
      if (!['GET', 'POST'].includes(req.method)) throw ERRORS.METHOD_NOT_ALLOWED();
      requireCloneAccess(session);
      requireInstanceAccess(session, instanceId);
      if (req.method === 'GET') {
        const operation = lookupClone(services, instanceId, url.searchParams.get('attemptId'));
        return sendJson(res, 200, { operation }, requestId);
      }
      const body = await readJson(req, config.limits.maxBodyBytes);
      const operation = startClone(services, instanceId, body, { actor: session.actor, requestId });
      return sendJson(res, 202, { operation }, requestId);
    }

    if (parts[4] === 'client-pack') {
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      const reference = parts[5] === 'reference';
      if (req.method !== (reference ? 'POST' : 'GET')) throw ERRORS.METHOD_NOT_ALLOWED();
      const action = reference ? 6 : 5;
      const download = parts.length === action + 1 && parts[action] === 'download';
      const kitMods = parts.length === action + 1 && parts[action] === 'kit-mods';
      const kit = kitMods || (parts.length === action + 1 && parts[action] === 'kit');
      if ((!download && !kit && parts.length !== action) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(instanceId)) {
        throw ERRORS.NOT_FOUND('未知客户端包');
      }
      const originalSession = session.sessionId;
      const authorizePack = () => {
        const current = authenticate(req);
        requireScope(current, 'read');
        requireScope(current, 'operate');
        requireInstanceAccess(current, instanceId);
        if ((kit || reference) && current.sessionId !== originalSession) throw ERRORS.FORBIDDEN();
      };
      let referenceVersions;
      if (reference) {
        if (req.url !== '/' + parts.join('/') || req.headers['content-encoding'] !== undefined ||
            req.headers.range !== undefined || req.headersDistinct['content-type']?.length !== 1 ||
            req.headersDistinct.authorization?.length !== 1) {
          throw ERRORS.BAD_REQUEST('请仅提交包含版本编号的 JSON 对象。');
        }
        if ((download || kit) && !/^"[a-f0-9]{64}"$/.test(req.headers['if-match'] ?? '')) {
          throw ERRORS.BAD_REQUEST('请先核对清单，下载时需带上已确认的清单版本。');
        }
        const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 8192, 8192));
        const { validReferenceVersions } = await import('../runtime/client-pack/modrinth.js');
        if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'versions') || !validReferenceVersions(body.versions)) {
          throw ERRORS.BAD_REQUEST('请提交 1 至 512 个不重复的 Modrinth 版本编号，每个编号为 8 位英文字母或数字。');
        }
        referenceVersions = body.versions;
      } else if (kit && (req.url !== '/' + parts.join('/') ||
          req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0)) {
        throw ERRORS.BAD_REQUEST('下载玩家安装包时请勿附加参数或请求正文。');
      }
      if (kit) checkKitBuild(kitChecker, kitMods ? kitDownloader : undefined);
      const prepare = await loadClientPacks();
      const buildKit = kit ? (await import('../runtime/client-pack/kit.js')).playerKit : null;
      if (res.destroyed) return;
      if (reference) authorizePack();
      const abort = new AbortController();
      const disconnect = () => abort.abort();
      res.once('close', disconnect);
      let result;
      try {
        result = await prepare(instanceId, abort.signal, referenceVersions);
      } finally {
        res.off('close', disconnect);
      }
      if (res.destroyed) return;
      authorizePack();
      const { preview, archive } = result;
      if (!download && !kit) return sendJson(res, 200, preview, requestId);
      if (!preview.ready) throw ERRORS.CONFLICT(preview.message, { code: preview.code });
      const etag = '"' + preview.versionId + '"';
      if (req.headers['if-match'] !== undefined && req.headers['if-match'] !== etag) {
        throw ERRORS.CONFLICT('客户端包已变更，请重新检查。', { code: 'CHANGED' });
      }
      let payload = archive;
      if (kit) {
        const checker = kitCheckerBytes(kitChecker);
        const downloader = kitMods ? kitCheckerBytes(kitDownloader) : undefined;
        if (kitMods) checkKitBuild(kitChecker);
        payload = buildKit(preview, archive, checker, downloader);
      }
      const filename = kit ? 'blockisle-kit-' + instanceId + '.zip' : 'blockisle-' + instanceId + '.mrpack';
      res.writeHead(200, {
        ...securityHeaderValues(), 'content-type': 'application/zip', 'content-length': payload.length,
        'content-disposition': 'attachment; filename="' + filename + '"',
        'x-blockisle-sha256': createHash('sha256').update(payload).digest('hex'),
        'cache-control': 'no-store', etag, 'x-request-id': requestId,
      });
      return res.end(payload);
    }

    if (parts.length === 5 && parts[4] === 'preflight') {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      return sendJson(res, 200, await preflight(instanceId, await readJson(req, config.limits.maxBodyBytes)), requestId);
    }

    if (parts.length === 5 && parts[4] === 'startup-eligibility') {
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'read');
      requireInstanceAccess(session, instanceId);
      const instance = services.instances.get(instanceId);
      if (!instance || instance.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
      const eligibility = await buildStartupEligibility({
        db: services.instances.db,
        instances: services.instances,
        bindings: services.bindings,
        coreReceipts: services.coreReceipts,
        instanceId,
        dataDir: config.dataDir,
      });
      return sendJson(res, 200, eligibility, requestId);
    }

    if (parts.length === 7 && parts[4] === 'migrations' && parts[6] === 'publication-status') {
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'read');
      requireInstanceAccess(session, instanceId);
      const migrationId = parts[5];
      const status = buildMigrationPublicationStatus({
        db: services.instances.db,
        receipts: services.coreReceipts,
        instanceId,
        migrationId,
      });
      return sendJson(res, 200, status, requestId);
    }

    if (parts.length === 5 && parts[4] === 'port-status') {
      requireScope(session, 'read');
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      requireInstanceAccess(session, instanceId);
      const result = await services.processManager.portStatus(instanceId);
      return sendJson(res, 200, result, requestId);
    }

    if (parts[4] === 'maintenance-countdown' && services.maintenanceCountdown) {
      const cancel = parts.length === 6 && parts[5] === 'cancel';
      if (!cancel && parts.length !== 5) throw ERRORS.NOT_FOUND();
      requireInstanceAccess(session, instanceId);
      const path = '/api/v1/instances/' + instanceId + '/maintenance-countdown' + (cancel ? '/cancel' : '');
      if (req.url !== path) throw ERRORS.BAD_REQUEST('维护计划不接受附加参数。');
      const service = services.maintenanceCountdown;
      if (!cancel && req.method === 'GET') return sendJson(res, 200, service.get(instanceId), requestId);
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      const original = services.processManager.children.get(instanceId);
      const body = await readJson(req, Math.min(config.limits.maxBodyBytes ?? 1024, 1024));
      if (res.destroyed) return;
      const current = authenticate(req);
      if (current.sessionId !== session.sessionId) throw ERRORS.FORBIDDEN();
      requireScope(current, 'read');
      requireScope(current, 'operate');
      requireInstanceAccess(current, instanceId);
      if (services.isClosing?.() || !server.listening) throw ERRORS.CONFLICT('后台正在退出');
      if (!cancel && original !== services.processManager.children.get(instanceId)) {
        throw ERRORS.CONFLICT('服务器进程已变更，请重新确认。', { reason: 'process-changed' });
      }
      const result = cancel ? service.cancel(instanceId, body, current) : service.schedule(instanceId, body, current);
      return sendJson(res, cancel ? 200 : 201, result, requestId);
    }

    if (parts.length === 5 && parts[4] === 'actions') {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      const body = await readJson(req, config.limits.maxBodyBytes);
      const action = body.action;
      const ctx2 = { requestId, actor: session.actor };
      if (action === 'start') {
        const result = await services.processManager.start(instanceId, body, ctx2);
        return sendJson(res, 200, { action, result }, requestId);
      }
      if (action === 'prepare-repair' && services.processManager?.prepareRepair) {
        const authorize = () => {
          const current = authenticate(req);
          if (current.sessionId !== session.sessionId) throw ERRORS.FORBIDDEN();
          requireScope(current, 'read');
          requireScope(current, 'operate');
          requireInstanceAccess(current, instanceId);
          if (services.isClosing?.()) throw ERRORS.CONFLICT('后台正在退出');
        };
        authorize();
        if (body.confirm !== true || typeof body.revision !== 'string' ||
            !/^[a-f0-9]{32}$/.test(body.revision) || Object.keys(body).length !== 3) {
          throw ERRORS.BAD_REQUEST('请确认这一次异常退出，随后再进入停服维护。');
        }
        const result = await services.processManager.prepareRepair(instanceId, body.revision, { ...ctx2, authorize });
        return sendJson(res, 200, { action, result }, requestId);
      }
      if (action === 'restart' && services.processManager?.restart) {
        const result = await services.processManager.restart(instanceId, body, ctx2);
        return sendJson(res, 200, { action, result }, requestId);
      }
      if (action === 'stop') {
        const result = await services.processManager.stop(instanceId, {
          graceful: body.graceful, gracefulOnly: body.gracefulOnly, timeoutMs: body.timeoutMs,
        }, ctx2);
        if (result.state === 'failed') {
          throw new ApiError('INSTANCE_STOP_FAILED', result.stopped ? '进程已退出，但未能正常停服' : '未确认停服，请检查实例状态',
            { status: 409, details: result });
        }
        return sendJson(res, result.state === 'stopping' ? 202 : 200, { action, result }, requestId);
      }
      if (action === 'save' && services.scheduler) {
        const result = await services.scheduler.saveNow(instanceId, ctx2);
        return sendJson(res, 200, { action, result }, requestId);
      }
      if (action === 'kill') {
        const result = await services.processManager.kill(instanceId, ctx2);
        return sendJson(res, result.state === 'stopping' ? 202 : 200, { action, result }, requestId);
      }
      throw ERRORS.ACTION_UNSUPPORTED(String(action));
    }

    if (parts.length === 5 && parts[4] === 'players') {
      requireInstanceAccess(session, instanceId);
      if (req.method === 'GET') {
        const roster = await services.processManager.playerRoster(instanceId);
        return sendJson(res, 200, { ...roster, canOperate: tokenStore.hasScope(session, 'operate') }, requestId);
      }
      if (req.method === 'POST') {
        requireScope(session, 'operate');
        const command = playerActionCommand(await readJson(req, config.limits.maxBodyBytes));
        if (command === null) throw ERRORS.BAD_REQUEST('玩家名称、操作或原因不合法');
        const result = services.processManager.writeConsole(instanceId, command, { requestId, actor: session.actor });
        return sendJson(res, 200, result, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 5 && parts[4] === 'console') {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      const body = await readJson(req, config.limits.maxBodyBytes);
      const result = services.processManager.writeConsole(instanceId, body.command, { requestId, actor: session.actor });
      return sendJson(res, 200, result, requestId);
    }

    if (parts.length === 5 && parts[4] === 'logs') {
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      requireInstanceAccess(session, instanceId);
      const buffer = services.processManager.logBuffer(instanceId);
      const rawCursor = url.searchParams.get('cursor');
      const cursor = Number(rawCursor ?? 0);
      if (!Number.isInteger(cursor) || cursor < 0) throw ERRORS.BAD_REQUEST('cursor 不合法');
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? null : Number(rawLimit);
      if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 200)) throw ERRORS.BAD_REQUEST('limit 必须为 1..200');
      const entries = buffer.since(cursor);
      const items = limit === null ? entries : rawCursor === null ? entries.slice(-limit) : entries.slice(0, limit);
      return sendJson(res, 200, { items, ...buffer.info() }, requestId);
    }

    if (parts.length === 6 && parts[4] === 'logs' && parts[5] === 'stream') {
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      requireInstanceAccess(session, instanceId);
      return streamLogs(req, res, url, session, instanceId);
    }

    if (parts.length === 5 && parts[4] === 'migrations') {
      requireInstanceAccess(session, instanceId);
      if (req.method === 'GET') {
        const history = services.migrationAccess ?? services.migrationService;
        return sendJson(res, 200, { items: history.list(instanceId) }, requestId);
      }
      if (req.method === 'POST') {
        requireScope(session, 'operate');
        const body = await readJson(req, config.limits.maxBodyBytes);
        const { migrationService } = await migrationCommands(req, session, instanceId);
        return sendJson(res, 201, { migration: migrationService.begin(instanceId, body, { requestId, actor: session.actor }) }, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 6 && parts[4] === 'migrations' && parts[5] === 'publish') {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      if (!services.migrationAccess && !services.managedMigrations) throw ERRORS.NOT_FOUND('受管发布服务不可用');
      const body = await readJson(req, config.limits.maxBodyBytes);
      const { managedMigrations } = await migrationCommands(req, session, instanceId);
      const op = managedMigrations.publish(instanceId, body, { requestId, actor: session.actor });
      return sendJson(res, 202, { operation: services.operations.view(op) }, requestId);
    }

    if (parts.length === 7 && parts[4] === 'migrations' && parts[6] === 'trial') {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      const body = await readJson(req, config.limits.maxBodyBytes);
      const { migrationService } = await migrationCommands(req, session, instanceId);
      return sendJson(res, 200, { migration: await migrationService.trial(instanceId, parts[5], body, { requestId, actor: session.actor }) }, requestId);
    }

    if (parts.length === 7 && parts[4] === 'migrations' && parts[6] === 'rollback-published') {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      if (!services.migrationAccess && !services.managedMigrations) throw ERRORS.NOT_FOUND('受管回滚服务不可用');
      const body = await readJson(req, config.limits.maxBodyBytes);
      const { managedMigrations } = await migrationCommands(req, session, instanceId);
      const op = managedMigrations.rollbackPublished(instanceId, parts[5], body, { requestId, actor: session.actor });
      return sendJson(res, 202, { operation: services.operations.view(op) }, requestId);
    }

    if (parts.length === 7 && parts[4] === 'migrations' && ['confirm', 'rollback'].includes(parts[6])) {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'operate');
      requireInstanceAccess(session, instanceId);
      const fn = parts[6];
      const context = { requestId, actor: session.actor };
      const { managedMigrations, migrationService } = await migrationCommands(req, session, instanceId);
      const managed = fn === 'rollback' ? await managedMigrations?.rollback(instanceId, parts[5], context) : null;
      const migration = managed ?? migrationService[fn](instanceId, parts[5], context);
      return sendJson(res, 200, { migration }, requestId);
    }

    if (parts.length === 5 && parts[4] === 'schedules') {
      requireInstanceAccess(session, instanceId);
      if (req.method === 'GET') return sendJson(res, 200, { items: services.scheduler.list(instanceId) }, requestId);
      if (req.method === 'POST') {
        requireScope(session, 'operate');
        const body = await readJson(req, config.limits.maxBodyBytes);
        return sendJson(res, 201, { schedule: services.scheduler.create(instanceId, body, { requestId, actor: session.actor }) }, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 6 && parts[4] === 'schedules') {
      requireInstanceAccess(session, instanceId);
      requireScope(session, 'operate');
      if (req.method === 'PATCH') {
        const body = await readJson(req, config.limits.maxBodyBytes);
        return sendJson(res, 200, { schedule: services.scheduler.update(instanceId, parts[5], body, { requestId, actor: session.actor }) }, requestId);
      }
      if (req.method === 'DELETE') {
        return sendJson(res, 200, services.scheduler.remove(instanceId, parts[5], { requestId, actor: session.actor }), requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 5 && parts[4] === 'memory') {
      requireInstanceAccess(session, instanceId);
      if (!services.processManager?.getMemory) throw ERRORS.NOT_IMPLEMENTED();
      const editable = tokenStore.hasScope(session, 'operate');
      if (req.method === 'GET') {
        requireScope(session, 'read');
        return sendJson(res, 200, { ...services.processManager.getMemory(instanceId), editable }, requestId);
      }
      if (req.method === 'PUT') {
        requireScope(session, 'operate');
        const body = await readJson(req, config.limits.maxBodyBytes);
        const memory = await services.processManager.updateMemory(instanceId, body);
        return sendJson(res, 200, { ...memory, editable }, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 5 && parts[4] === 'metrics') {
      requireInstanceAccess(session, instanceId);
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      let metrics;
      if (services.processManager?.metrics) {
        metrics = await services.processManager.metrics(instanceId);
      } else {
        const raw = services.instances.get(instanceId);
        let disk = null;
        try {
          const stat = fs.statfsSync(raw.rootDir);
          disk = { totalBytes: stat.bsize * stat.blocks, freeBytes: stat.bsize * stat.bavail, usedBytes: stat.bsize * (stat.blocks - stat.bavail) };
        } catch { /* disk unavailable */ }
        metrics = { instanceId, sampledAtMs: Date.now(), process: null, disk, players: { online: null, max: null, reason: 'no-source' }, tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source' };
      }
      return sendJson(res, 200, { metrics }, requestId);
    }

    if (parts.length === 5 && parts[4] === 'files') {
      requireInstanceAccess(session, instanceId);
      requireScope(session, 'read');
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      const rel = url.searchParams.get('path') ?? '';
      return sendJson(res, 200, services.configService.list(instanceId, rel), requestId);
    }

    if (parts.length === 6 && parts[4] === 'files' && parts[5] === 'content') {
      requireInstanceAccess(session, instanceId);
      const rel = url.searchParams.get('path');
      if (req.method === 'GET') {
        requireScope(session, 'read');
        return sendJson(res, 200, services.configService.read(instanceId, rel), requestId);
      }
      if (req.method === 'PUT') {
        requireScope(session, 'operate');
        const body = await readJson(req, config.limits.maxBodyBytes);
        const result = await services.configService.write(instanceId, rel, { content: body.content, ifMatch: req.headers['if-match'] }, { requestId, actor: session.actor });
        return sendJson(res, 200, result, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 5 && parts[4] === 'server-properties' && services.configService?.readServerProperties) {
      requireInstanceAccess(session, instanceId);
      if (req.method === 'GET') {
        requireScope(session, 'read');
        return sendJson(res, 200, services.configService.readServerProperties(instanceId, tokenStore.hasScope(session, 'operate')), requestId);
      }
      if (req.method === 'PATCH') {
        requireScope(session, 'operate');
        const body = await readJson(req, config.limits.maxBodyBytes);
        const result = await services.configService.writeServerProperties(instanceId, body, req.headers['if-match'], { requestId, actor: session.actor });
        return sendJson(res, 200, result, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 5 && parts[4] === 'config') {
      requireInstanceAccess(session, instanceId);
      const rel = url.searchParams.get('path');
      if (req.method === 'GET') {
        requireScope(session, 'read');
        return sendJson(res, 200, services.configService.read(instanceId, rel), requestId);
      }
      if (req.method === 'PUT') {
        requireScope(session, 'operate');
        const body = await readJson(req, config.limits.maxBodyBytes);
        return sendJson(res, 200, await services.configService.write(instanceId, rel, { content: body.content, ifMatch: req.headers['if-match'] }, { requestId, actor: session.actor }), requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 6 && parts[4] === 'java-binding' && parts[5] === 'provision' && services.javaProvisioner) {
      requireInstanceAccess(session, instanceId);
      if (req.method === 'GET') {
        requireScope(session, 'read');
        const plan = services.javaProvisioner.plan(instanceId);
        return sendJson(res, 200, { ...plan, canProvision: tokenStore.hasScope(session, 'admin') }, requestId);
      }
      if (req.method === 'POST') {
        requireScope(session, 'admin');
        const body = await readJson(req, config.limits.maxBodyBytes);
        const op = services.javaProvisioner.start(instanceId, body, { requestId, actor: session.actor });
        return sendJson(res, 202, { operation: services.operations.view(op) }, requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if (parts.length === 5 && parts[4] === 'java-binding') {
      requireScope(session, req.method === 'GET' ? 'read' : 'operate');
      requireInstanceAccess(session, instanceId);
      if (req.method === 'GET') return sendJson(res, 200, services.javaService.bindingFor(instanceId), requestId);
      if (req.method === 'PUT') {
        const body = await readJson(req, config.limits.maxBodyBytes);
        return sendJson(res, 200, services.javaService.setBinding(instanceId, body, { requestId, actor: session.actor }), requestId);
      }
      throw ERRORS.METHOD_NOT_ALLOWED();
    }

    if ((parts.length === 5 || parts.length === 6) && parts[4] === 'operations' && services.operations?.listForInstance) {
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      requireScope(session, 'read');
      requireInstanceAccess(session, instanceId);
      const instance = services.instances.get(instanceId);
      if (!instance || instance.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
      if (parts.length === 6) {
        services.marketplaceAttempts?.assertOperationAccess(session, parts[5]);
        return sendJson(res, 200, { operation: services.operations.getForInstance(instanceId, parts[5]) }, requestId);
      }
      const encodedCursor = url.searchParams.get('cursor');
      if (encodedCursor && encodedCursor.length > 160) throw ERRORS.BAD_REQUEST('任务游标不合法');
      const { items, nextCursor } = services.operations.listForInstance(instanceId, {
        limit: Number(url.searchParams.get('limit') ?? 20),
        state: url.searchParams.get('state'),
        cursor: decodeCursor(encodedCursor),
        marketplaceViewer: services.marketplaceAttempts?.viewer(session),
      });
      return sendJson(res, 200, { items, nextCursor: encodeCursor(nextCursor) }, requestId);
    }

    throw ERRORS.NOT_FOUND('未知资源');
  }

  // Keep the REST list and the connection-local activity indicator on
  // the same permissions, including session-owned marketplace operations.
  function visibleTransfer(task, actor) {
    if (task.instanceId == null) {
      if (!tokenStore.hasScope(actor, 'admin') || actor.instanceIds !== null) return null;
    } else if (actor.instanceIds && !actor.instanceIds.includes(task.instanceId)) return null;
    try { services.marketplaceAttempts?.assertOperationAccess(actor, task.id); }
    catch (error) {
      if (error.code === 'OPERATION_NOT_FOUND') return null;
      throw error;
    }
    const instance = task.instanceId ? services.instances.get(task.instanceId) : null;
    if (task.instanceId && (!instance || instance.deletedAtMs)) return null;
    return { ...task, instanceName: instance?.name ?? null };
  }

  async function handleTransfers(req, res, session, parts, requestId) {
    requireScope(session, 'read');
    const center = services.operations.transfers;
    const admin = tokenStore.hasScope(session, 'admin');
    const operate = tokenStore.hasScope(session, 'operate');
    const canConfigure = admin && operate && session.instanceIds === null;
    const canPrioritize = canConfigure && !center.closing && typeof center.waitingTransfers === 'function';
    const history = services.operations.transferHistory;
    const localAdmin = !center.closing && !services.isClosing?.() && isLocalStaticAdmin(req, session, tokenStore);
    const canCheckSources = localAdmin;
    const canManageHistory = localAdmin && history && typeof services.operations.downloadHistory === 'function';
    // File I/O may outlive a paired session. Keep this synchronous so storage
    // can check the original caller immediately before each mutation.
    const sessionId = session.sessionId;
    function authorize() {
      const current = authenticate(req);
      if (current.sessionId !== sessionId || current.instanceIds !== null) throw ERRORS.FORBIDDEN();
      for (const scope of ['read', 'operate', 'admin']) requireScope(current, scope);
      return current;
    }
    function recheckSettings() {
      const current = authorize();
      if (services.operations?.transfers !== center || center.closing || services.isClosing?.()) {
        throw ERRORS.CONFLICT('下载中心已变更，请刷新后重试。');
      }
      return current;
    }
    function partialsAvailable() {
      return services.operations?.transfers === center && center.available &&
        typeof center.listPartials === 'function' && typeof center.removePartial === 'function';
    }
    if (parts[3] === 'check-source') {
      if (!canCheckSources) throw ERRORS.FORBIDDEN('仅本机完整管理员可检查下载源。');
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      if (req.url !== '/api/v1/transfers/check-source' || req.headers['content-encoding'] !== undefined) {
        throw ERRORS.BAD_REQUEST('检查下载源不能附加参数或压缩正文。');
      }
      // The single allowed field and its value contain no colon. Reject
      // duplicate keys (also escaped spellings) before JSON.parse loses them.
      const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 128, 128),
        text => text.split(':').length === 2 ? JSON.parse(text) : null);
      if (Object.keys(body).length !== 1 || typeof body.source !== 'string') {
        throw ERRORS.BAD_REQUEST('仅接受下载源编号。');
      }
      if (!checkSource) {
        const { createSourceChecks } = await import('../sources/provider-checks.mjs');
        checkSource ??= createSourceChecks();
      }
      if (res.destroyed) return;
      const abort = new AbortController();
      const disconnect = () => abort.abort();
      const recheck = () => {
        const current = recheckSettings();
        if (!server.listening || req.aborted || res.destroyed || current.actor !== session.actor ||
            !isLocalStaticAdmin(req, current, tokenStore)) throw ERRORS.FORBIDDEN();
      };
      res.once('close', disconnect);
      try {
        const result = await checkSource(body.source, abort.signal, recheck);
        if (res.destroyed) return;
        recheck();
        return sendJson(res, 200, { result }, requestId);
      } finally { res.off('close', disconnect); }
    }
    if (parts[3] === 'history') {
      if (!canManageHistory) throw ERRORS.FORBIDDEN('仅本机管理员可管理下载记录。');
      const base = '/api/v1/transfers/history';
      const clear = req.url === base + '/clear';
      if (!clear && req.url !== base) throw ERRORS.BAD_REQUEST('不能附加路径或查询参数。');
      if (clear ? req.method !== 'POST' : !['GET', 'PUT'].includes(req.method)) throw ERRORS.METHOD_NOT_ALLOWED();
      let action;
      if (req.method === 'GET') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
          throw ERRORS.BAD_REQUEST('此请求不能带正文。');
        }
      } else {
        if (req.headers['content-encoding']) throw ERRORS.BAD_REQUEST('请提交未压缩的 JSON 对象。');
        const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 512, 512));
        if (clear ? Object.keys(body).length : Object.keys(body).length !== 1 || typeof body.enabled !== 'boolean') {
          throw ERRORS.BAD_REQUEST(clear ? '清空记录只接受空对象。' : '仅接受 enabled 布尔值。');
        }
        action = clear ? 'clear' : body.enabled;
      }
      if (res.destroyed) return;
      // No asynchronous gap from the final local identity check through the
      // SQLite change and current-instance/marketplace visibility checks.
      const current = recheckSettings();
      if (!isLocalStaticAdmin(req, current, tokenStore) || services.operations.transferHistory !== history) {
        throw ERRORS.FORBIDDEN();
      }
      try {
        const result = services.operations.downloadHistory(sessionId, action);
        const items = result.items.map(item => visibleTransfer(item, session)).filter(Boolean);
        return sendJson(res, 200, { enabled: result.enabled, items }, requestId);
      } catch {
        throw new ApiError('TRANSFER_HISTORY_UNAVAILABLE', '无法读写下载记录，请检查数据目录和可用空间后重试。', { status: 503 });
      }
    }
    if (parts[3] === 'pack-cache') {
      if (!canConfigure) throw ERRORS.FORBIDDEN();
      if (typeof center.packCacheStatus !== 'function') throw ERRORS.NOT_FOUND('当前后台不支持整合包小文件复用');
      const base = '/api/v1/transfers/pack-cache';
      const clear = req.url === base + '/clear';
      if (!clear && req.url !== base) throw ERRORS.BAD_REQUEST('不能附加路径或查询参数。');
      if (clear ? req.method !== 'POST' : !['GET', 'PUT'].includes(req.method)) throw ERRORS.METHOD_NOT_ALLOWED();
      let enabled;
      if (req.method === 'GET') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
          throw ERRORS.BAD_REQUEST('此请求不能带正文。');
        }
      } else {
        const input = await readJson(req, Math.min(config.limits.maxBodyBytes ?? 1024, 1024));
        if (Object.keys(input).length !== 1 || (clear ? input.confirm !== true : typeof input.enabled !== 'boolean')) {
          throw ERRORS.BAD_REQUEST(clear ? '请明确确认清理整合包小文件。' : '仅接受 enabled 布尔值。');
        }
        enabled = input.enabled;
      }
      recheckSettings();
      try {
        const status = clear ? await center.clearPackCache(recheckSettings)
          : req.method === 'GET' ? await center.packCacheStatus(recheckSettings)
            : await center.configurePackCache(enabled, recheckSettings);
        recheckSettings();
        return sendJson(res, 200, status, requestId);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw ERRORS.CONFLICT('无法访问整合包缓存，请检查磁盘空间与数据目录权限后重试。');
      }
    }
    if (parts[3] === 'partials') {
      if (!canConfigure) throw ERRORS.FORBIDDEN();
      if (!partialsAvailable()) throw ERRORS.NOT_FOUND('当前后台不支持管理下载断点');
      const base = '/api/v1/transfers/partials';
      const id = parts[4];
      const recheck = () => {
        authorize();
        if (!partialsAvailable() || services.isClosing?.()) throw ERRORS.CONFLICT('下载中心已变更，请刷新后重试');
      };
      if (parts[5] === 'extend') {
        if (!localAdmin) throw ERRORS.FORBIDDEN('仅本机管理员可以延长断点。');
        if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
        if (!/^[0-9a-f]{64}$/.test(id) || parts.length !== 6 || req.url !== base + '/' + id + '/extend' ||
            req.headers['content-encoding'] !== undefined) throw ERRORS.BAD_REQUEST('请从当前断点列表选择。');
        if (typeof center.extendPartial !== 'function') throw ERRORS.NOT_FOUND('当前后台不支持延长断点。');
        const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 64, 64),
          text => text.split(':').length === 2 ? JSON.parse(text) : null);
        if (Object.keys(body).length !== 1 || body.days !== 7) throw ERRORS.BAD_REQUEST('只能从最后写入算起保留 7 天。');
        const permit = () => {
          const current = recheckSettings();
          if (!isLocalStaticAdmin(req, current, tokenStore) || req.aborted || res.destroyed ||
              !server.listening || !partialsAvailable()) throw ERRORS.FORBIDDEN();
        };
        permit();
        try {
          const result = await center.extendPartial(id, permit);
          if (result?.extended !== true || !Number.isSafeInteger(result.expiresAtMs) || result.expiresAtMs <= Date.now()) {
            throw ERRORS.CONFLICT('未能确认新的保留期限，请刷新列表。');
          }
          return sendJson(res, 200, { extended: true, expiresAtMs: result.expiresAtMs }, requestId);
        } catch (error) {
          if (error instanceof ApiError) throw error;
          throw ERRORS.CONFLICT('未能延长断点，请刷新后重试。');
        }
      }
      const canReview = typeof center.store?.libraryEntry === 'function';
      if (req.method === 'POST' && ['plan', 'resume'].includes(parts[5])) {
        const submit = parts[5] === 'resume';
        if (!canReview) throw ERRORS.NOT_FOUND('当前后台不支持直接续传');
        if (!/^[0-9a-f]{64}$/.test(id) || req.url !== base + '/' + id + '/' + parts[5]) {
          throw ERRORS.BAD_REQUEST('请从当前断点列表选择，不能附加其他参数。');
        }
        const body = await readJson(req, Math.min(config.limits.maxBodyBytes ?? 1024, 1024), true);
        if (submit ? Object.keys(body).length !== 2 || body.confirm !== true ||
            typeof body.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(body.fingerprint) : Object.keys(body).length) {
          throw ERRORS.BAD_REQUEST(submit ? '请核对并确认当前续传计划。' : '核对断点只接受空对象。');
        }
        const { resumeLibrary } = await import('../sources/resume-library.mjs');
        if (res.destroyed) return;
        const abort = new AbortController();
        const disconnect = () => abort.abort();
        res.once('close', disconnect);
        try {
          const result = await resumeLibrary({ center, services, dataDir: config.dataDir, session, requestId, id,
            fingerprint: body.fingerprint, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]), authorize: recheck });
          if (!res.destroyed) return sendJson(res, submit ? 202 : 200, result, requestId);
        } catch (error) {
          if (res.destroyed) return;
          if (error instanceof ApiError) throw error;
          throw ERRORS.CONFLICT('无法核对续传信息，请刷新后重试。');
        } finally { res.off('close', disconnect); }
        return;
      }
      if (req.method !== 'GET' && req.method !== 'DELETE') throw ERRORS.METHOD_NOT_ALLOWED();
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
        throw ERRORS.BAD_REQUEST('此请求不能带正文');
      }
      const list = req.method === 'GET';
      if (!list && !/^[0-9a-f]{64}$/.test(id)) throw ERRORS.BAD_REQUEST('下载断点标识无效，请刷新列表');
      if (req.url !== (list ? base : base + '/' + id)) {
        throw ERRORS.BAD_REQUEST('断点请求不能附加其他路径或参数');
      }
      try {
        if (list) {
          const { items, sampledAtMs, availableBytes } = await center.listPartials();
          // The center validates public labels. Never spread storage records
          // into the response, even if more internal fields are added later.
          const rows = items.map(({ id, kind = null, label = null, bytes, total, lastWriteMs, expiresAtMs, resumeKind, extended }) => {
            const row = { id, kind, label, bytes, total, lastWriteMs, expiresAtMs };
            if (extended === true) row.extended = true;
            if (canReview && !center.closing && (
              (kind === CORE_LIBRARY_OPERATION && resumeKind === 'core') ||
              (kind === JAVA_LIBRARY_OPERATION && resumeKind === 'java' && services.javaProvisioner)
            )) row.resumeKind = resumeKind;
            return row;
          });
          recheck();
          const result = { items: rows, sampledAtMs };
          if (localAdmin && !center.closing && typeof center.extendPartial === 'function') result.canExtend = true;
          if (Number.isSafeInteger(availableBytes) && availableBytes >= 0) result.availableBytes = availableBytes;
          return sendJson(res, 200, result, requestId);
        }
        const result = await center.removePartial(id, recheck);
        if (result?.removed !== true) throw ERRORS.CONFLICT('断点已变更或正在使用，请刷新列表');
        return sendJson(res, 200, { removed: true }, requestId);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        // Raw filesystem errors can include private cache paths.
        throw ERRORS.INTERNAL();
      }
    }
    if (parts.length === 4 && parts[3] === 'preferences' && req.method === 'PUT') {
      if (!canConfigure) throw ERRORS.FORBIDDEN();
      const input = await readJson(req, config.limits.maxBodyBytes);
      recheckSettings();
      await center.configure(input, recheckSettings);
      // Neither the host clock nor an effective cap may reach a session
      // whose scope changed during the atomic rename. Keep old PUT shapes.
      recheckSettings();
      const daily = Object.hasOwn(input, 'dailyLimit');
      return sendJson(res, 200, center.preferences(daily || Object.hasOwn(input, 'gameLimitKiBps'), daily), requestId);
    }
    function canReconnect(item) {
      // The engine owns the live, exact 206 lease. Do not extend its offer
      // to packs, file groups, or a backend shutting down between polls.
      return Number.isSafeInteger(item.reconnectRevision) && item.reconnectRevision > 0 &&
        item.pausable && item.state === 'downloading' && item.connections === 1 &&
        !item.pack && !item.libraries && !item.files && !item.fallback && !item.manualRestarts &&
        !center.closing && !services.isClosing?.() && typeof center.reconnect === 'function' &&
        isReconnectKind(item.kind);
    }
    // A running file's share is separate from queue order. Only the local
    // administrator can see or change this live offer, never the compact feed.
    function bandwidthPreference(item) {
      if (!localAdmin || !canConfigure || !item.pausable || item.state !== 'downloading' ||
          !isReconnectKind(item.kind) || !Number.isSafeInteger(item.connections) || item.connections < 1 ||
          item.pack || item.libraries || item.files || typeof center.bandwidthOffer !== 'function' ||
          typeof center.setBandwidthPriority !== 'function') return null;
      const offer = center.bandwidthOffer(item.id);
      if (!Number.isSafeInteger(offer?.revision) || offer.revision < 1 || typeof offer.preferred !== 'boolean') return null;
      return { revision: offer.revision, preferred: offer.preferred };
    }
    function visible(task) {
      const item = visibleTransfer(task, session);
      if (!item) return null;
      const control = operate && (task.kind !== JAVA_PROVISION_OPERATION || admin);
      item.cancellable = control && task.cancellable;
      item.pausable = control && task.pausable;
      if (Object.hasOwn(item, 'reconnectRevision') && !canReconnect(item)) delete item.reconnectRevision;
      return item;
    }
    const visibleItems = () => center.list(sessionId).map(visible).filter(Boolean);
    if (parts.length === 3 && req.method === 'GET') {
      const items = visibleItems();
      for (const item of items) {
        const offer = bandwidthPreference(item);
        if (offer) item.bandwidthPreference = offer;
        else delete item.bandwidthPreference;
      }
      if (canPrioritize) numberWaitingTransfers(center, items);
      if (canConfigure) authorize();
      return sendJson(res, 200, { items, canConfigure, canControlQueue: operate, resumable: Boolean(center.available),
        ...(canPrioritize ? { canPrioritize: true } : {}),
        ...(canManageHistory && { canManageHistory: true }),
        ...(canCheckSources && { canCheckSources: true }),
        ...(canConfigure && center.canAdjustParallelism === true && { canAdjustParallelism: true }),
        ...center.preferences(canConfigure, canConfigure),
        ...(canConfigure && partialsAvailable() ? { canManagePartials: true } : {}) }, requestId);
    }
    if (parts[4] === 'bandwidth-priority') {
      if (!localAdmin || !canConfigure) throw ERRORS.FORBIDDEN();
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      const id = parts[3];
      if (parts.length !== 5 || req.url !== '/api/v1/transfers/' + id + '/bandwidth-priority' ||
          req.headers['content-encoding'] !== undefined) {
        throw ERRORS.BAD_REQUEST('调整带宽不接受附加参数或压缩正文。');
      }
      // The two scalar fields have exactly two separators. Reject duplicate
      // keys before JSON.parse can drop one of them.
      const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 128, 128),
        text => text.split(':').length === 3 ? JSON.parse(text) : null);
      if (Object.keys(body).length !== 2 || !Object.hasOwn(body, 'preferred') || !Object.hasOwn(body, 'revision') ||
          typeof body.preferred !== 'boolean' || !Number.isSafeInteger(body.revision) || body.revision < 1) {
        throw ERRORS.BAD_REQUEST('请使用当前下载的带宽选项。');
      }
      const current = authorize();
      if (!isLocalStaticAdmin(req, current, tokenStore) || req.aborted || res.destroyed || !server.listening) {
        throw ERRORS.FORBIDDEN();
      }
      if (services.operations?.transfers !== center || center.closing || services.isClosing?.()) {
        throw ERRORS.CONFLICT('下载中心已变更，请刷新后重试。');
      }
      const row = center.list(sessionId).find(task => task.id === id);
      const item = row && visibleTransfer(row, current);
      if (!item) throw ERRORS.OPERATION_NOT_FOUND();
      const offer = bandwidthPreference(item);
      if (!offer || offer.revision !== body.revision || offer.preferred === body.preferred) {
        throw ERRORS.CONFLICT('下载或限速已变化，请查看当前带宽分配。');
      }
      center.setBandwidthPriority(id, body.revision, body.preferred);
      return sendJson(res, 200, { ok: true }, requestId);
    }
    if (parts.length === 5 && parts[4] === 'prioritize' && req.method === 'POST') {
      if (!canConfigure) throw ERRORS.FORBIDDEN();
      const id = parts[3];
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0 ||
          req.url !== '/api/v1/transfers/' + id + '/prioritize') {
        throw ERRORS.BAD_REQUEST('置顶请求不能带正文或其他参数');
      }
      // Rebuild visibility on every request. No await between the last
      // session check and rotation of the current source queue.
      const items = visibleItems();
      authorize();
      if (!items.some(item => item.id === id)) throw ERRORS.OPERATION_NOT_FOUND();
      if (!canPrioritize || services.operations?.transfers !== center || center.closing || services.isClosing?.() ||
          !prioritizeTransfer(center, items, id)) {
        throw ERRORS.CONFLICT('任务已在队首或当前无法置顶，请刷新下载队列。');
      }
      return sendJson(res, 200, { ok: true }, requestId);
    }
    if (parts.length === 4 && ['pause-all', 'resume-all'].includes(parts[3]) && req.method === 'POST') {
      requireScope(session, 'operate');
      const items = visibleItems();
      const action = parts[3] === 'pause-all' ? 'pause' : 'resume';
      const changed = center.controlQueue(items, action, session.sessionId);
      return sendJson(res, 200, { changed }, requestId);
    }
    if (parts.length === 5 && parts[4] === 'reconnect') {
      requireScope(session, 'operate');
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      const id = parts[3];
      if (req.url !== '/api/v1/transfers/' + id + '/reconnect' || req.headers['content-encoding'] !== undefined) {
        throw ERRORS.BAD_REQUEST('重新连接不能附加参数或压缩正文。');
      }
      // A sole numeric value has one colon. Reject duplicate keys, including
      // escaped spellings, before parsing loses that distinction.
      const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 128, 128),
        text => text.split(':').length === 2 ? JSON.parse(text) : null);
      if (Object.keys(body).length !== 1 || !Number.isSafeInteger(body.revision) || body.revision <= 0) {
        throw ERRORS.BAD_REQUEST('请使用当前下载分段的连接编号。');
      }
      const current = authenticate(req);
      if (current.sessionId !== sessionId) throw ERRORS.FORBIDDEN();
      requireScope(current, 'read');
      requireScope(current, 'operate');
      if (services.operations?.transfers !== center) throw ERRORS.CONFLICT('下载中心已变更，请刷新后重试。');
      const item = center.list(sessionId).find(row => row.id === id);
      if (!item || !visibleTransfer(item, current)) throw ERRORS.OPERATION_NOT_FOUND();
      if (item.kind === JAVA_PROVISION_OPERATION) requireScope(current, 'admin');
      if (!canReconnect(item) || item.reconnectRevision !== body.revision) {
        throw ERRORS.CONFLICT('连接已变化或正在处理数据，请核对最新进度。');
      }
      // No await between refreshing permissions and claiming this exact response.
      center.reconnect(id, body.revision);
      return sendJson(res, 200, { ok: true }, requestId);
    }
    if (parts.length === 5 && ['pause', 'resume'].includes(parts[4]) && req.method === 'POST') {
      requireScope(session, 'operate');
      const task = center.list().find(row => row.id === parts[3]);
      if (!task || !visible(task)) throw ERRORS.OPERATION_NOT_FOUND();
      if (task.kind === JAVA_PROVISION_OPERATION) requireScope(session, 'admin');
      center.control(task.id, parts[4]);
      return sendJson(res, 200, { ok: true }, requestId);
    }
    throw ERRORS.NOT_FOUND('未知下载操作');
  }

  async function handleOperations(req, res, session, parts, requestId) {
    if (parts.length === 4 && req.method === 'GET') {
      requireScope(session, 'read');
      services.marketplaceAttempts?.assertOperationAccess(session, parts[3]);
      const op = services.operations.get(parts[3]);
      if (op.kind === 'instance.clone') requireCloneAccess(session);
      if (op.instanceId !== null) requireInstanceAccess(session, op.instanceId);
      else requireScope(session, 'admin');
      if ([JAVA_LIBRARY_OPERATION, CORE_LIBRARY_OPERATION].includes(op.kind) && session.instanceIds !== null) throw ERRORS.FORBIDDEN();
      return sendJson(res, 200, { operation: op }, requestId);
    }
    if (parts.length === 5 && parts[4] === 'cancel' && req.method === 'POST') {
      requireScope(session, 'operate');
      services.marketplaceAttempts?.assertOperationAccess(session, parts[3]);
      const existing = services.operations.get(parts[3]);
      if (existing.kind === 'instance.clone') requireCloneAccess(session);
      if (existing.kind === JAVA_PROVISION_OPERATION) requireScope(session, 'admin');
      if (existing.instanceId !== null) requireInstanceAccess(session, existing.instanceId);
      else requireScope(session, 'admin');
      if ([JAVA_LIBRARY_OPERATION, CORE_LIBRARY_OPERATION].includes(existing.kind) && session.instanceIds !== null) throw ERRORS.FORBIDDEN();
      return sendJson(res, 200, { operation: services.operations.cancel(parts[3]) }, requestId);
    }
    throw ERRORS.NOT_FOUND('未知资源');
  }

  async function handleRuntimes(req, res, session, parts, requestId) {
    if (parts[3] === 'rebind') {
      if (!isLocalStaticAdmin(req, session, tokenStore)) throw ERRORS.FORBIDDEN('仅本机完整管理员可批量更换 Java。');
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      if (req.url !== '/api/v1/runtimes/rebind' || req.headers['content-encoding'] !== undefined) {
        throw ERRORS.BAD_REQUEST('批量换绑不接受附加参数或压缩正文。');
      }
      if (typeof services.javaService?.rebindMany !== 'function') throw ERRORS.NOT_FOUND();
      const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 4096, 4096), text => {
        // Only a flat set of fields and IDs is accepted. No value contains a
        // colon, so this also rejects duplicate keys lost during JSON.parse.
        const data = JSON.parse(text);
        return text.split(':').length === 1 + Object.keys(data).length ? data : null;
      });
      const current = authenticate(req);
      if (current.sessionId !== session.sessionId || current.actor !== session.actor ||
          !isLocalStaticAdmin(req, current, tokenStore) || req.aborted || res.destroyed ||
          !server.listening || services.isClosing?.()) throw ERRORS.FORBIDDEN();
      return sendJson(res, 200, services.javaService.rebindMany(body, {
        requestId, actor: current.actor, sessionId: current.sessionId,
      }), requestId);
    }
    if (parts.at(-1) === 'references') {
      if (!canReadGlobalAdminData(session)) throw ERRORS.FORBIDDEN();
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      if (parts.length !== 5 || req.url !== '/api/v1/runtimes/' + parts[3] + '/references' ||
          req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0) {
        throw ERRORS.BAD_REQUEST();
      }
      // Managed IDs can contain a build suffix with a literal or encoded '+'.
      const id = parts[3].replace(/%2B/gi, '+');
      if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/.test(id)) throw ERRORS.BAD_REQUEST();
      if (typeof services.javaService?.instanceReferences !== 'function') throw ERRORS.NOT_FOUND();
      return sendJson(res, 200, services.javaService.instanceReferences(id), requestId);
    }
    if (parts[3] === 'library' && services.javaProvisioner) {
      requireScope(session, 'admin');
      if (session.instanceIds !== null) throw ERRORS.FORBIDDEN();
      if (parts.length === 4 && req.method === 'GET') {
        return sendJson(res, 200, services.javaProvisioner.libraryOptions(), requestId);
      }
      if (parts.length === 5 && parts[4] === 'plan' && req.method === 'POST') {
        const body = await readJson(req, config.limits.maxBodyBytes);
        return sendJson(res, 200, { plan: await services.javaProvisioner.libraryPlan(body) }, requestId);
      }
      if (parts.length === 4 && req.method === 'POST') {
        requireScope(session, 'operate');
        const body = await readJson(req, config.limits.maxBodyBytes);
        const op = services.javaProvisioner.startLibrary(body, { requestId, actor: session.actor });
        return sendJson(res, 202, { operation: services.operations.view(op) }, requestId);
      }
    }

    if (parts.length === 3 && req.method === 'GET') {
      requireScope(session, 'read');
      const canManage = tokenStore.hasScope(session, 'admin');
      const canDownload = Boolean(services.javaProvisioner && session.instanceIds === null && canManage && tokenStore.hasScope(session, 'operate'));
      const canViewReferences = canReadGlobalAdminData(session) && typeof services.javaService.instanceReferences === 'function';
      const canRebindMany = typeof services.javaService.rebindMany === 'function' && isLocalStaticAdmin(req, session, tokenStore);
      return sendJson(res, 200, { items: services.javaService.list(), canManage, canDownload, canRebindMany,
        ...(canViewReferences && { canViewReferences: true }) }, requestId);
    }
    if (parts.length === 4 && parts[3] === 'install' && req.method === 'POST') {
      requireScope(session, 'admin');
      const body = await readJson(req, config.limits.maxBodyBytes);
      const op = services.javaInstaller.startInstall(body, { requestId, actor: session.actor });
      return sendJson(res, 202, { operation: services.operations.view(op) }, requestId);
    }
    if (parts.length === 4 && parts[3] === 'import' && req.method === 'POST') {
      requireScope(session, 'admin');
      const body = await readJson(req, config.limits.maxBodyBytes);
      const result = services.javaService.importRuntime(body, { requestId, actor: session.actor });
      return sendJson(res, result.existing ? 200 : 201, result, requestId);
    }
    if (parts.length === 5 && parts[4] === 'delete-preflight' && req.method === 'GET') {
      requireScope(session, 'admin');
      return sendJson(res, 200, services.javaService.deletePreflight(parts[3]), requestId);
    }
    if (parts.length === 5 && parts[4] === 'restore' && req.method === 'POST') {
      requireScope(session, 'admin');
      return sendJson(res, 200, services.javaService.restore(parts[3], { requestId, actor: session.actor }), requestId);
    }
    if (parts.length === 4 && req.method === 'DELETE') {
      requireScope(session, 'admin');
      return sendJson(res, 200, services.javaService.remove(parts[3], { requestId, actor: session.actor }), requestId);
    }
    throw ERRORS.NOT_FOUND('未知资源');
  }

  async function preflight(instanceId, input) {
    const instance = services.instanceService.getOrThrow(instanceId);
    const raw = services.instances.get(instanceId);
    const checks = [];
    const push = (name, ok, detail = null) => checks.push({ name, ok, detail });

    try {
      resolveInside(raw.rootDir, 'server');
      push('path_boundary', true);
    } catch (error) {
      push('path_boundary', false, error.code);
    }

    try {
      const propsFile = path.join(raw.rootDir, 'server.properties');
      const props = fs.existsSync(propsFile) ? fs.readFileSync(propsFile, 'utf8') : '';
      const worldRoot = resolveWorldRoot(raw.rootDir, props);
      push('world_root', true, worldRoot.replace(raw.rootDir, '<instance>'));
    } catch (error) {
      push('world_root', false, error.code);
    }

    const port = input.port ?? instance.port ?? null;
    if (port === null) push('port', true, 'no-port-configured');
    else if (!Number.isInteger(port) || port < 1 || port > 65535) push('port', false, 'invalid');
    else push('port', await isPortAvailable(port), { port });

    const lock = services.instances.db.prepare('SELECT owner_pid FROM instance_lock WHERE instance_id = ?').get(instanceId);
    push('lock', !lock || lock.owner_pid === null, lock ? { ownerPid: lock.owner_pid } : null);
    push('java_binding', instance.javaBinding !== null, instance.javaBinding?.version ?? null);
    return { instanceId, ok: checks.every((c) => c.ok), checks };
  }

  function authenticate(req) {
    const header = req.headers.authorization;
    const ip = req.socket.remoteAddress ?? 'unknown';
    // A missing header is normal for unauthenticated page loads: 401 only,
    // never counted. Only a presented-but-invalid credential is a failure.
    if (typeof header !== 'string' || header.length === 0) throw ERRORS.UNAUTHORIZED();
    const session = tokenStore.verify(header);
    if (session) {
      // Successful auth clears this peer's failure window immediately.
      authFailures.delete(ip);
      // Every authenticated session gets an opaque, stable id for SSE ownership.
      // Product SessionStore already supplies one; custom/scoped token stores get a
      // non-reversible token hash here (never the raw bearer, never a guessed actor).
      if (typeof session.sessionId !== 'string' || session.sessionId.length === 0) {
        const presented = header.slice('Bearer '.length).trim();
        session.sessionId = `sid_${createHash('sha256').update(presented, 'utf8').digest('hex').slice(0, 32)}`;
        session.clientName ??= 'token-derived';
      }
      if (session.expiresAtMs === undefined) session.expiresAtMs = null;
      return session;
    }
    const now = Date.now();
    const entry = authFailures.get(ip);
    const window = entry && entry.resetAt > now ? entry : { count: 0, resetAt: now + 60000 };
    window.count += 1;
    authFailures.set(ip, window);
    if (window.count > config.limits.authFailuresPerMinute) throw ERRORS.AUTH_RATE_LIMITED();
    throw ERRORS.UNAUTHORIZED();
  }

  function requireCloneAccess(session) {
    for (const scope of ['read', 'operate', 'admin']) requireScope(session, scope);
    if (session.instanceIds !== null) throw ERRORS.FORBIDDEN('限定会话无法克隆实例');
  }

  function canReadGlobalAdminData(session) {
    return session.instanceIds === null && tokenStore.hasScope(session, 'read') && tokenStore.hasScope(session, 'admin');
  }

  function requireScope(session, scope) {
    if (!tokenStore.hasScope(session, scope)) throw ERRORS.FORBIDDEN(`需要 ${scope} 权限`);
  }

  function requireInstanceAccess(session, instanceId) {
    if (!session.instanceIds) return;
    if (!session.instanceIds.includes(instanceId)) throw ERRORS.INSTANCE_FORBIDDEN(instanceId);
  }

  /** Reserve one SSE slot; the matching release happens exactly once in trackSseStream(). */
  function reserveSse(session) {
    if (typeof session.sessionId !== 'string' || session.sessionId.length === 0) {
      throw ERRORS.UNAUTHORIZED('会话标识缺失');
    }
    const perSession = sse.perSession.get(session.sessionId) ?? 0;
    if (sse.global >= config.limits.sseMaxGlobal || perSession >= config.limits.sseMaxPerSession) {
      throw ERRORS.SSE_CONNECTION_LIMIT();
    }
    sse.global += 1;
    sse.perSession.set(session.sessionId, perSession + 1);
  }

  function releaseSse(session) {
    sse.global = Math.max(0, sse.global - 1);
    const next = Math.max(0, (sse.perSession.get(session.sessionId) ?? 1) - 1);
    if (next === 0) sse.perSession.delete(session.sessionId);
    else sse.perSession.set(session.sessionId, next);
  }

  /**
   * Track one open SSE stream by its opaque authenticated sessionId. Expiry closes
   * only that stream; explicit revoke closes every stream of exactly that session.
   * Timers are bounded and unref'ed; listeners are removed on close.
   */
  function trackSseStream(session, req, res, { kind, instanceId = null, cleanup }) {
    const entry = { sessionId: session.sessionId, kind, instanceId, closed: false, cleaned: false };
    entry.cleanup = () => {
      if (entry.cleaned) return;
      entry.cleaned = true;
      try { cleanup?.(); } catch { /* listener/timer cleanup must not throw */ }
      const set = sse.streams.get(entry.sessionId);
      if (set !== undefined) {
        set.delete(entry);
        if (set.size === 0) sse.streams.delete(entry.sessionId);
      }
      releaseSse(session);
    };
    entry.close = (reason = 'closed') => {
      if (entry.closed) return;
      entry.closed = true;
      try { res.write(`event: stream.end\ndata: ${JSON.stringify({ reason })}\n\n`); } catch { /* gone */ }
      try { res.end(); } catch { /* gone */ }
      entry.cleanup();
    };
    let set = sse.streams.get(entry.sessionId);
    if (set === undefined) { set = new Set(); sse.streams.set(entry.sessionId, set); }
    set.add(entry);
    let expiryTimer = null;
    if (Number.isInteger(session.expiresAtMs)) {
      const delay = Math.max(0, session.expiresAtMs - Date.now());
      expiryTimer = setTimeout(() => entry.close('expired'), Math.min(delay, 2 ** 31 - 1));
      expiryTimer.unref?.();
    }
    const onDisconnect = () => entry.close('disconnect');
    req.once('close', onDisconnect);
    res.once('close', onDisconnect);
    entry.cleanup = ((inner) => () => { clearTimeout(expiryTimer); req.off('close', onDisconnect); res.off('close', onDisconnect); inner(); })(entry.cleanup);
    return entry;
  }

  function closeSessionStreams(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return 0;
    const set = sse.streams.get(sessionId);
    if (set === undefined) return 0;
    let closed = 0;
    for (const stream of [...set]) { stream.close('revoked'); closed += 1; }
    return closed;
  }

  function streamLogs(req, res, url, session, instanceId) {
    const cursor = parseLastEventId(req.headers['last-event-id'] ?? url.searchParams.get('fromSeq'));
    reserveSse(session);
    let heartbeat, unsubscribe, replay;
    let stream;
    try {
      stream = trackSseStream(session, req, res, {
        kind: 'instance',
        instanceId,
        cleanup: () => { clearInterval(heartbeat); unsubscribe?.(); if (replay) res.off('drain', replay); },
      });
      const buffer = services.processManager.logBuffer(instanceId);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-blockisle-event-epoch': streamEpoch,
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        ...securityHeaderValues(),
      });
      // Compare with this instance's log sequence before the first write can
      // block. A cursor from a previous daemon may be ahead of the new ring.
      let last = previousStream(req) || cursor > buffer.seq ? null : cursor;
      let blocked = !res.write(': connected\n\n');
      const send = (line) => {
        last = line.seq;
        blocked = !writeEvent(res, { seq: line.seq, topic: 'log.line', instanceId, atMs: line.tsMs, data: line });
      };
      replay = () => {
        blocked = false;
        // Reuse the instance ring when the socket drains. Slow connections hold
        // only their cursor, even while the process continues producing logs.
        const { firstSeq } = buffer.info();
        if (last === null) {
          last = firstSeq - 1;
          blocked = !writeStreamReset(res, firstSeq, instanceId);
        } else if (last + 1 < firstSeq) {
          const dropped = firstSeq - last - 1;
          last = firstSeq - 1;
          blocked = !res.write(`event: stream.dropped\ndata: ${JSON.stringify({ dropped })}\n\n`);
        }
        if (blocked) return;
        for (const line of buffer.since(last)) {
          send(line);
          if (blocked) break;
        }
      };
      res.on('drain', replay);
      if (!blocked) replay();
      unsubscribe = bus.subscribe((event) => {
        if (blocked || event.topic !== 'log.line' || event.instanceId !== instanceId || event.data.seq <= last) return;
        send(event.data);
      });
      heartbeat = setInterval(() => { if (!blocked) blocked = !res.write(': ping\n\n'); }, config.limits.heartbeatMs);
      heartbeat.unref?.();
      return undefined;
    } catch (error) {
      if (stream !== undefined) stream.close('error');
      else releaseSse(session);
      throw error;
    }
  }

  function streamEvents(req, res, url, session) {
    requireScope(session, 'read');
    reserveSse(session);
    const state = { heartbeat: null, unsubscribe: null, stopDownloads: null };
    let stream;
    let flush = null;
    try {
      stream = trackSseStream(session, req, res, {
        kind: 'global',
        instanceId: null,
        cleanup: () => {
          clearInterval(state.heartbeat);
          state.unsubscribe?.();
          state.stopDownloads?.();
          if (flush !== null) res.off('drain', flush);
        },
      });

      const lastEventId = parseLastEventId(req.headers['last-event-id'] ?? url.searchParams.get('lastEventId'));
      const topics = parseTopics(url.searchParams.get('topics'));
      const allow = (event) => visible(session, event) && topicAllowed(topics, event.topic);

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-blockisle-event-epoch': streamEpoch,
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        ...securityHeaderValues(),
      });
      res.write(': connected\n\n');

      let lastSent = lastEventId;
      let blocked = false;
      const pending = [];
      let dropped = 0;

      // This is a current reading, never an event to put in the replay
      // buffer. A slow reader retains just the latest unsent value. Writing
      // without an id leaves the durable instance cursor untouched.
      let sentSummary;
      let nextSummary;
      function flushSummary() {
        if (blocked || nextSummary === undefined || !res.writable || stream.closed) return;
        const data = nextSummary;
        nextSummary = undefined;
        if (sentSummary === data) return;
        sentSummary = data;
        blocked = !res.write(`event: downloads.summary\ndata: ${data}\n\n`);
      }
      function sample(rows) {
        if (stream.closed || !res.writable) return;
        let summary = null;
        try {
          if (rows) {
            const visibleRows = [];
            for (const row of rows) {
              if (visibleTransfer(row, session)) visibleRows.push(row.sample);
            }
            if (visibleRows.length) summary = summarizeDownloads(visibleRows);
          }
        } catch {
          // An unverified permission or unavailable database clears the
          // previous reading. Never infer a total from just part of a list.
        }
        nextSummary = JSON.stringify(summary);
        flushSummary();
      }

      flush = () => {
        blocked = false;
        while (pending.length > 0 && !blocked) {
          const event = pending.shift();
          blocked = !writeEvent(res, event);
        }
        if (dropped > 0 && !blocked) {
          const n = dropped;
          dropped = 0;
          blocked = !res.write(`event: stream.dropped\ndata: ${JSON.stringify({ dropped: n })}\n\n`);
        }
        flushSummary();
      };
      const send = (event) => {
        if (blocked) {
          if (pending.length < config.limits.sseMaxPending) pending.push(event);
          else dropped += 1;
          return;
        }
        blocked = !writeEvent(res, event);
      };

      const first = bus.firstSeq();
      if (previousStream(req) || lastEventId > bus.seq || (lastEventId > 0 && lastEventId < first - 1)) {
        lastSent = first - 1;
        writeStreamReset(res, first, null);
      }
      for (const event of bus.since(lastSent)) {
        if (!allow(event)) continue;
        writeEvent(res, event);
        lastSent = Math.max(lastSent, event.seq);
      }
      state.unsubscribe = bus.subscribe((event) => {
        if (event.seq <= lastSent || !allow(event)) return;
        lastSent = event.seq;
        send(event);
      });
      if (topics?.includes('downloads.summary') && typeof services.operations?.transfers?.observeDownloads === 'function') {
        state.stopDownloads = services.operations.transfers.observeDownloads(sample);
      }
      state.heartbeat = setInterval(() => {
        if (!blocked) blocked = !res.write(': ping\n\n');
      }, config.limits.heartbeatMs);
      state.heartbeat.unref?.();
      res.on('drain', flush);
      return undefined;
    } catch (error) {
      if (stream !== undefined) stream.close('error');
      else releaseSse(session);
      throw error;
    }
  }

  return { server, state, bus, hasStatic, activeRequests: () => activeRequests };
}

function visible(session, event) {
  if (!session.instanceIds) return true;
  return event.instanceId === null ? false : session.instanceIds.includes(event.instanceId);
}

function securityHeaderValues() {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  };
}

function securityHeaders(res) {
  for (const [key, value] of Object.entries(securityHeaderValues())) res.setHeader(key, value);
}

function parseTopics(value) {
  if (!value) return null;
  const list = value.split(',').map((t) => t.trim()).filter(Boolean);
  return list.length ? list : null;
}

function topicAllowed(topics, topic) {
  if (!topics) return true;
  return topics.some((prefix) => topic === prefix || topic.startsWith(`${prefix}.`));
}

function writeEvent(res, event) {
  if (!res.writable) return true;
  return res.write(`id: ${event.seq}\nevent: ${event.topic}\ndata: ${JSON.stringify(event)}\n\n`);
}

function writeStreamReset(res, firstSeq, instanceId) {
  // A disconnect right after reset must replay the first retained item.
  // Both rings resume strictly after the last received SSE id, including 0.
  return writeEvent(res, {
    seq: firstSeq - 1, topic: 'stream.reset', instanceId, atMs: Date.now(), firstSeq, data: { firstSeq },
  });
}

function metaBody(config, hasStatic, hasAiRoutes, services) {
  const providerConfigured = aiProviderConfigured(config, services);
  const exposeStub = process.env.MC001_EXPOSE_TEST_CAPS === '1';
  const aiCapabilities = hasAiRoutes
    ? {
        overlay: true,
        planFile: providerConfigured,
        applyFile: providerConfigured,
        rollbackFile: true,
        paid: false,
        providerConfigured,
        ...(exposeStub ? { outboundStub: true } : {}),
      }
    : false;
  return {
    version: config.version,
    node: process.version,
    sqlite: 'experimental',
    events: { bufferSize: config.limits.eventBufferSize, maxPerSession: config.limits.sseMaxPerSession },
    limits: { maxBodyBytes: config.limits.maxBodyBytes, requestTimeoutMs: config.limits.requestTimeoutMs },
    capabilities: {
      instances: { create: true, list: true, get: true },
      events: { sse: true, replay: true, topics: true,
        ...(typeof services.operations?.transfers?.observeDownloads === 'function' && { downloadSummary: true }) },
      actions: { start: true, stop: true, stopTracking: true, restart: Boolean(services.processManager?.restart), save: Boolean(services.scheduler), kill: true },
      instanceTasks: Boolean(services.operations?.listForInstance),
      startupEligibility: true,
      portStatus: Boolean(services.processManager?.portStatus),
      logs: true,
      metrics: true,
      instanceMemory: Boolean(services.processManager?.getMemory),
      ...(services.maintenanceCountdown ? { maintenanceCountdown: true } : {}),
      schedules: { save: Boolean(services.scheduler), snapshot: config.backupsEnabled && Boolean(services.scheduler) },
      console: true,
      config: true,
      serverProperties: Boolean(services.configService?.readServerProperties),
      files: true,
      backups: config.backupsEnabled,
      ...(config.backupsEnabled && { scheduledCleanup: true }),
      fabricAudit: true,
      forgeAudit: true,
      pluginAudit: true,
      ...(services.instances?.db && services.operations?.transfers && services.coreReceipts?.getActive && services.instanceLocks?.withLock
        ? { fabricServerPrepare: true } : {}),
      componentUpdates: true,
      ...(typeof services.operations?.transfers?.packCacheStatus === 'function' ? { packReuse: true } : {}),
      components: { list: true, install: true, lifecycle: true, upgrade: true, remove: true,
        settings: Boolean(services.configService?.readEditableSnapshot) },
      marketplace: true,
      marketplaceInstallRecovery: Boolean(services.marketplaceAttempts),
      runtimes: true,
      runtimeInstall: true,
      javaBinding: true,
      preflight: true,
      migrations: {
        available: true,
        partial: true,
        managedPublish: {
          available: (services.migrationAccess ?? services.managedMigrations)?.isAvailable() === true,
          targetCore: 'purpur',
          targetVersions: ['1.21.4', '1.21.5'],
          requiresExactBuild: true,
        },
        reason: 'managed publish requires an eligible stopped instance and an exact official build',
      },
      remote: Boolean(config.remoteEnabled),
      staticWeb: hasStatic,
      adminShutdown: false,
      ai: aiCapabilities,
      core: {
        plan: true,
        install: true,
        installerDownloadOnly: true,
        managedLoaders: process.platform === 'darwin' ? managedLoaderChoices() : [],
        managedLoaderClone: managedLoaderCloneAvailable(services),
        foliaInstall: true,
        replaceExisting: false,
        eulaStartGate: true,
      },
    },
  };
}

function pickRequestId(req) {
  const header = req.headers['x-request-id'];
  if (typeof header === 'string' && REQUEST_ID_RE.test(header) && header.length <= 64) return header;
  return uuidv4();
}

function parseUrl(req) {
  try {
    return new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  } catch {
    throw ERRORS.BAD_REQUEST('URL 不合法');
  }
}

function allowedHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
}

function assertHost(req, port) {
  const host = req.headers.host;
  if (!port || typeof host !== 'string' || !allowedHosts(port).has(host.toLowerCase())) {
    throw new ApiError('HOST_REJECTED', 'Host 不被允许', { status: 403 });
  }
}

function allowedOrigin(req, config, port) {
  const origin = req.headers.origin;
  if (!origin) return null;
  const sameOrigin = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]);
  if (sameOrigin.has(origin.toLowerCase())) return origin;
  if (config.remoteEnabled && config.remoteOrigins.includes(origin)) return origin;
  return null;
}

function parseLastEventId(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw ERRORS.BAD_REQUEST('Last-Event-ID 不合法');
  return n;
}

function decodeCursor(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Number.isInteger(parsed.c) || typeof parsed.i !== 'string') throw new Error('bad cursor');
    return { createdAtMs: parsed.c, id: parsed.i };
  } catch {
    throw ERRORS.BAD_REQUEST('cursor 不合法');
  }
}

export function encodeCursor(cursor) {
  if (!cursor) return null;
  return Buffer.from(JSON.stringify({ c: cursor.createdAtMs, i: cursor.id }), 'utf8').toString('base64url');
}

async function readJson(req, maxBytes, requireBody = false) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) throw ERRORS.BAD_REQUEST('Content-Type 必须为 application/json');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw ERRORS.PAYLOAD_TOO_LARGE();
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      req.destroy();
      throw ERRORS.PAYLOAD_TOO_LARGE();
    }
    chunks.push(chunk);
  }
  if (total === 0 && !requireBody) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw ERRORS.BAD_REQUEST('请求体必须是 JSON 对象');
    }
    return parsed;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw ERRORS.BAD_REQUEST('JSON 解析失败');
  }
}

// Static assets already exist: unlike writable instance paths we never
// need to walk missing ancestors. Recheck each selected file, including
// a directory index or encoded sibling. Only the canonical root is shared.
function staticEntry(file) {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || ((stat.isFile() || stat.isDirectory()) && fs.realpathSync.native(file) === file)) return stat;
  } catch { /* Do not disclose the installation path. */ }
  throw ERRORS.NOT_FOUND('静态资源不存在');
}

function serveStatic(req, res, url, staticDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw ERRORS.METHOD_NOT_ALLOWED();
  // Only literal targets get guest policies. URL parsing, decoding and
  // the filesystem can all collapse otherwise distinct requests on macOS.
  const guestPolicy = GUEST_POLICIES.get(req.url);
  const embedded = req.url === PLAYER_FRAME;
  if (guestPolicy && (['authorization', 'proxy-authorization', 'cookie', 'range', 'transfer-encoding', 'content-encoding']
    .some(name => req.headers[name] !== undefined) || Number(req.headers['content-length'] ?? 0) !== 0)) {
    throw ERRORS.BAD_REQUEST('请直接打开玩家工具，勿附带凭据、请求正文或分段参数。');
  }
  let relative, requested;
  try {
    relative = embedded ? '/' + PLAYER_TOOL : decodeURIComponent(url.pathname.slice('/app'.length));
    // A trailing /.. can erase a document segment before URL.pathname is read.
    requested = req.url === url.pathname ? relative : decodeURIComponent(req.url.split(/[?#]/, 1)[0]);
  } catch { throw ERRORS.BAD_REQUEST('静态资源路径无效'); }
  if (!guestPolicy && /[\\/]player-(?:mods|receive)\.html(?:[\\/]|$)/iu.test(requested)) {
    throw ERRORS.NOT_FOUND('静态资源不存在');
  }
  if (!relative || relative === '/') relative = '/index.html';
  const local = relative.replace(/^\/+/, '');
  let file = path.resolve(staticDir, local);
  if (!local || local.includes('\u0000') || (file !== staticDir && !file.startsWith(staticDir + path.sep))) {
    throw ERRORS.PATH_ESCAPE({ path: relative });
  }
  const key = path.relative(staticDir, file).split(path.sep).join('/');
  if (/^(?:encoded|player-mods\.html)(?:\/|$)/iu.test(key) || /\.gz$/i.test(key)) throw ERRORS.NOT_FOUND('静态资源不存在');
  let stat = staticEntry(file);
  const playerTool = key === PLAYER_TOOL;
  const checker = key === OFFLINE_CHECKER;
  // Never serve another spelling of a protected document under the SPA
  // policy, nor fall through to a directory index in a partial build.
  if (!guestPolicy && !playerTool && !checker) {
    if (/^(?:blockisle-(?:mods|check)|player-receive)\.html(?:\/|$)/iu.test(key)) throw ERRORS.NOT_FOUND('静态资源不存在');
    if (stat?.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = staticEntry(file);
    }
    if (!stat) {
      // Don't turn an asset or a second layer of URL escaping into the SPA.
      if (path.extname(relative) || /%[a-f0-9]{2}/i.test(relative)) throw ERRORS.NOT_FOUND('静态资源不存在');
      file = path.join(staticDir, 'index.html');
      stat = staticEntry(file);
    }
  }
  if (!stat?.isFile()) throw ERRORS.NOT_FOUND('静态资源不存在');
  const ext = path.extname(file).toLowerCase();
  const immutable = ext !== '.html' && (key.startsWith('assets/') || /-[A-Za-z0-9_-]{8,}\./.test(path.basename(file)));
  if (/^assets\/[\w.-]+\.(?:js|css)$/.test(key) && (ext === '.js' || ext === '.css')) {
    res.setHeader('vary', 'Accept-Encoding, Origin');
    const compressed = path.join(staticDir, 'encoded', key + '.gz');
    const accept = req.headers['accept-encoding'];
    let encoding = staticEncoding(accept, true);
    if (encoding === 'gzip') {
      const encoded = staticEntry(compressed);
      if (encoded?.isFile()) stat = encoded;
      else encoding = staticEncoding(accept, false);
    }
    if (encoding === null) {
      res.writeHead(406, { 'cache-control': 'no-store', 'content-length': 0 });
      return res.end();
    }
    if (encoding === 'gzip') {
      file = compressed;
      res.setHeader('content-encoding', 'gzip');
    }
  }
  // The player tool runs in an opaque origin. Its bundled meta CSP
  // pins the script and style hashes and excludes all other sources.
  const html = ext === '.html';
  if (html && (!stat.size || stat.nlink !== 1)) throw ERRORS.NOT_FOUND('静态资源不存在');
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    // Keep the online CSP intact. This document runs only as a local file.
    ...(checker && { 'content-disposition': 'attachment; filename="BlockIsle-Check.html"' }),
    'content-length': stat.size,
    'cache-control': guestPolicy ? 'no-store' : immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'content-security-policy': guestPolicy ?? (playerTool ? PLAYER_POLICY : CONSOLE_POLICY),
    ...securityHeaderValues(),
    ...(embedded && { 'x-frame-options': 'SAMEORIGIN' }),
    // Preserve Origin on same-origin browser POSTs while suppressing cross-origin referrers.
    ...(html && { 'referrer-policy': playerTool ? 'no-referrer' : 'same-origin' }),
  });
  if (req.method === 'HEAD' || stat.size === 0) return res.end();
  // Use the negotiated representation's exact length: skip a final 64 KiB
  // EOF probe and never stream bytes beyond the advertised Content-Length.
  const stream = fs.createReadStream(file, {
    flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    end: stat.size - 1,
  });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function sendJson(res, status, body, requestId) {
  const payload = JSON.stringify(body);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-request-id': requestId,
    ...securityHeaderValues(),
  };
  if (status === 429) headers['retry-after'] = body?.error?.code === 'JOIN_CHECK_BUSY' ? '1' : '60';
  res.writeHead(status, headers);
  res.end(payload);
}
