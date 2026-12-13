import { ApiError, ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { assertGuestTransport, isLocalStaticAdmin, readGuestJson } from './watch-routes.js';
import { PackShares } from './pack-shares.js';

const REDEEM = '/api/v1/pack-shares/redeem';
const MANAGEMENT = /^\/api\/v1\/instances\/([^/]+)\/pack-shares(?:\/([a-f0-9]{32}))?$/;

function transport(req, pathname, config, guest) {
  if (req.url !== pathname) throw ERRORS.BAD_REQUEST('分享接口不接受查询参数或路径改写。');
  assertGuestTransport(req, config, guest);
  const headers = req.headers;
  if (req.rawHeaders.length > 128 || req.rawTrailers?.length ||
      ['cookie', 'proxy-authorization', 'content-encoding', 'range', 'trailer']
    .some(name => headers[name] !== undefined)) throw ERRORS.BAD_REQUEST('分享请求头无效。');
  if (guest && headers.authorization !== undefined) throw ERRORS.UNAUTHORIZED('领取时请仅使用领取码。');
  if (req.method !== 'POST' && (headers['transfer-encoding'] || Number(headers['content-length']) > 0)) {
    throw ERRORS.BAD_REQUEST('此请求不能带正文。');
  }
}

function download(res, { item, archive, release }) {
  // A slow or abandoned recipient cannot pin an in-flight snapshot forever.
  const done = () => {
    clearTimeout(timeout);
    res.off('finish', done);
    res.off('close', done);
    release();
  };
  const timeout = setTimeout(() => {
    done();
    res.destroy();
  }, 60_000).unref();
  res.once('finish', done);
  res.once('close', done);
  try {
    res.writeHead(200, {
      'content-type': 'application/zip', 'content-length': item.size, 'cache-control': 'no-store',
      'content-disposition': 'attachment; filename="BlockIsle-client-' + item.versionId.slice(0, 12) + '.mrpack"',
      'x-blockisle-sha256': item.sha256, etag: '"' + item.versionId + '"',
      'access-control-expose-headers': 'content-disposition, etag, x-blockisle-sha256',
    });
    res.end(archive);
  } catch (error) {
    done();
    throw error;
  }
}

function sendGrant(res, send, store, instanceId, grant) {
  const id = grant.item.id;
  const abandon = () => store.withdraw(instanceId, id);
  res.once('close', abandon);
  res.once('finish', () => res.off('close', abandon));
  try { send(201, grant); }
  catch (error) { abandon(); throw error; }
}

export function createPackShareRoutes({ config, services, tokenStore, authenticate, loadClientPacks }) {
  const { instances } = services;
  const store = new PackShares(instances);

  async function handle(req, res, { pathname }, send) {
    const guest = pathname === REDEEM;
    const check = () => {
      if (services.isClosing?.() || services.instances !== instances || req.aborted || req.socket.destroyed || res.destroyed) {
        throw ERRORS.FORBIDDEN();
      }
      transport(req, pathname, config, guest);
    };
    const read = () => readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 512, 512));
    const admin = () => {
      check();
      const session = authenticate(req);
      if (!isLocalStaticAdmin(req, session, tokenStore)) throw ERRORS.FORBIDDEN('仅本机管理员可管理客户端包分享。');
      return session.sessionId;
    };
    try {
      if (guest) {
        check();
        if (req.method === 'OPTIONS' && config.remoteEnabled && req.headers.origin &&
            req.headers['access-control-request-method'] === 'POST') {
          res.writeHead(204, { 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type',
            'cache-control': 'no-store' });
          return res.end();
        }
        if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
        const body = await read();
        check();
        return download(res, store.redeem(body));
      }
      const match = MANAGEMENT.exec(pathname);
      if (!match || !isUuid(match[1]) || match[1] !== match[1].toLowerCase()) throw ERRORS.NOT_FOUND();
      const [, instanceId, id] = match;
      const actor = admin();
      if (id) {
        if (req.method !== 'DELETE') throw ERRORS.METHOD_NOT_ALLOWED();
        return send(200, store.revoke(instanceId, id));
      }
      if (req.method === 'GET') return send(200, store.list(instanceId));
      if (req.method !== 'POST') throw ERRORS.METHOD_NOT_ALLOWED();
      const target = store.target(instanceId);
      const body = await read();
      if (admin() !== actor) throw ERRORS.FORBIDDEN();
      const plan = store.plan(instanceId, body);
      if (plan.createdAtMs !== target.createdAtMs) throw ERRORS.CONFLICT('实例已变更，请重新检查。');
      const prepare = await loadClientPacks();
      if (admin() !== actor) throw ERRORS.FORBIDDEN();
      if (store.target(instanceId).createdAtMs !== plan.createdAtMs) throw ERRORS.CONFLICT('实例已变更，请重新检查。');
      const abort = new AbortController();
      const disconnect = () => abort.abort();
      res.once('close', disconnect);
      try {
        const prepared = await prepare(instanceId, abort.signal);
        // No await between the final identity checks, capacity check and publication.
        if (admin() !== actor) throw ERRORS.FORBIDDEN();
        sendGrant(res, send, store, instanceId, store.issue(plan, prepared));
      } finally {
        res.off('close', disconnect);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // Never log parser, archive, socket or storage exceptions with request data.
      throw ERRORS.INTERNAL();
    }
  }

  return { handle, forget: id => store.forget(id), close: () => store.close() };
}
