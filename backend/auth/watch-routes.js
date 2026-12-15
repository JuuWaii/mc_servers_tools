import { ApiError, ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';

const ROOT = '/api/v1/watch';
const INVITATIONS = ROOT + '/invitations';
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const singleton = new Set(['host', 'authorization', 'origin', 'content-type', 'sec-fetch-site']);

function ambiguousHeaders(req) {
  const seen = new Set();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i].toLowerCase();
    if (singleton.has(key) && seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function localRequest(req) {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  return loopback.has(req.socket.localAddress) && loopback.has(req.socket.remoteAddress) &&
    (origin === undefined || origin.toLowerCase() === 'http://' + req.headers.host.toLowerCase()) &&
    (!site || site === 'same-origin' || site === 'none') &&
    !Object.keys(req.headers).some(key => /^(?:forwarded$|via$|x-real-ip$|x-forwarded-)/i.test(key));
}

export function isLocalStaticAdmin(req, session, tokenStore) {
  return Boolean(localRequest(req) && !ambiguousHeaders(req) && session.instanceIds === null &&
    session.clientName === 'static-local' && session.expiresAtMs === null &&
    ['read', 'operate', 'admin'].every(scope => tokenStore.hasScope(session, scope)) &&
    tokenStore.staticStore?.verify(req.headers.authorization));
}

export function canManageWatch(req, session, tokenStore, services) {
  return Boolean(services.watch && isLocalStaticAdmin(req, session, tokenStore));
}

export async function readGuestJson(req, maxBytes, parse = JSON.parse) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    throw ERRORS.BAD_REQUEST('请提交 JSON 对象');
  }
  if (Number(req.headers['content-length']) > maxBytes) throw ERRORS.PAYLOAD_TOO_LARGE();
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw ERRORS.PAYLOAD_TOO_LARGE();
    }
    chunks.push(chunk);
  }
  try {
    const body = parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* Do not echo parser diagnostics or any input. */ }
  throw ERRORS.BAD_REQUEST('请提交 JSON 对象');
}

// The outer app has already checked Host and the configured Origin allowlist.
// Remote access, when explicitly enabled, applies only to the two guest paths.
export function assertWatchTransport(req, { pathname }, config) {
  if (req.url !== pathname) throw ERRORS.BAD_REQUEST('临时看板不接受查询参数或路径改写');
  assertGuestTransport(req, config, pathname === ROOT + '/redeem' || pathname === ROOT + '/status');
}

export function assertGuestTransport(req, config, guest) {
  if (ambiguousHeaders(req)) throw ERRORS.BAD_REQUEST('请求头重复');
  if (localRequest(req)) return;
  const origin = req.headers.origin;
  const allowed = origin === undefined ? !['same-site', 'cross-site'].includes(req.headers['sec-fetch-site'])
    : origin && origin !== 'null' && config.remoteOrigins?.includes(origin);
  if (!guest || !config.remoteEnabled || !allowed) throw ERRORS.ORIGIN_REJECTED_ORIGIN();
}

export async function handleWatch(req, { pathname }, { services, tokenStore, authenticate, config, send }) {
  const watch = services.watch;
  if (!watch) throw ERRORS.NOT_FOUND();
  if (req.method !== 'POST' && (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
    throw ERRORS.BAD_REQUEST('此请求不能带正文');
  }
  const read = async () => {
    const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes, 1024));
    if (services.watch !== watch || services.isClosing?.() || req.aborted || req.socket.destroyed) throw ERRORS.FORBIDDEN();
    return body;
  };
  const admin = () => {
    const session = authenticate(req);
    if (!canManageWatch(req, session, tokenStore, services)) throw ERRORS.FORBIDDEN('仅本机全局管理员可管理临时看板');
    return session.sessionId;
  };
  try {
    if (pathname === ROOT + '/redeem') {
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      if (req.headers.authorization !== undefined) throw ERRORS.UNAUTHORIZED('兑换时请仅使用邀请码');
      return send(200, watch.redeem(await read()));
    }
    if (pathname === ROOT + '/status') {
      if (req.method !== 'GET') throw ERRORS.METHOD_NOT_ALLOWED();
      return send(200, watch.status(req.headers.authorization));
    }
    if (pathname === INVITATIONS) {
      const actor = admin();
      if (req.method === 'GET') return send(200, watch.list());
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      const body = await read();
      if (admin() !== actor) throw ERRORS.FORBIDDEN();
      return send(201, watch.issue(body));
    }
    if (pathname.startsWith(INVITATIONS + '/')) {
      admin();
      if (req.method !== 'DELETE') throw ERRORS.METHOD_NOT_ALLOWED();
      const id = pathname.slice(INVITATIONS.length + 1);
      if (!isUuid(id)) throw ERRORS.NOT_FOUND();
      return send(200, watch.revoke(id));
    }
    throw ERRORS.NOT_FOUND();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // No raw parser, storage or socket errors in logs or responses.
    throw ERRORS.INTERNAL();
  }
}
