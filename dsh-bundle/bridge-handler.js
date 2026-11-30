/** Host 侧 DSH translator bridge：仅 loopback + 精确 Host + 同源 + 常量时间 Bearer；可独立单测。 */
import { timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 65536;
const MAX_TEXT_CHARS = 8000;

function isLoopback(address) {
  if (!address) return false;
  const value = String(address);
  return value === '::1' || value === '127.0.0.1' || value.startsWith('127.') || value.startsWith('::ffff:127.');
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a)); const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function createDshBridgeHandler({ getToken, transport, allowedHosts, allowedOrigins = [] }) {
  if (typeof getToken !== 'function') throw new Error('getToken required');
  return async function handleBridge(req, res) {
    if (!isLoopback(req.socket?.remoteAddress)) { send(res, 403, { error: { code: 'NOT_LOOPBACK' } }); return; }
    const host = String(req.headers.host ?? '');
    if (!Array.isArray(allowedHosts) || !allowedHosts.includes(host)) { send(res, 403, { error: { code: 'BAD_HOST' } }); return; }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.includes(origin)) { send(res, 403, { error: { code: 'BAD_ORIGIN' } }); return; }
    if (String(req.headers['sec-fetch-site'] ?? '') === 'cross-site') { send(res, 403, { error: { code: 'CROSS_SITE' } }); return; }
    if (req.method !== 'POST') { send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }); return; }

    const token = await getToken();
    const auth = String(req.headers.authorization ?? '');
    if (!token || !safeEqual(auth, `Bearer ${token}`)) { send(res, 401, { error: { code: 'UNAUTHORIZED' } }); return; }
    if (!transport || typeof transport.translate !== 'function') { send(res, 503, { error: { code: 'TRANSLATOR_UNAVAILABLE' } }); return; }

    let size = 0; const chunks = []; let tooLarge = false; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; req.destroy(); }, 30000);
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { tooLarge = true; break; }
        chunks.push(chunk);
      }
      if (tooLarge) { send(res, 413, { error: { code: 'BODY_TOO_LARGE' } }); return; }
      if (timedOut) return;
      let payload;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { send(res, 400, { error: { code: 'BAD_BODY' } }); return; }
      if (payload.confirmOutbound !== true) { send(res, 428, { error: { code: 'OUTBOUND_CONSENT_REQUIRED' } }); return; }
      const maskedText = typeof payload.maskedText === 'string' ? payload.maskedText : '';
      if (!maskedText || maskedText.length > MAX_TEXT_CHARS) { send(res, 400, { error: { code: 'BAD_SOURCE', message: `maskedText 必须是 1..${MAX_TEXT_CHARS} 字符` } }); return; }
      const provider = String(payload.provider ?? 'bing');
      const paid = provider === 'deepseek-account' || provider === 'deepseek-official';
      if (paid) {
        // Round 1: paid routes disabled until Host derives a trusted session from exec.agent.id.
        send(res, 501, { error: { code: 'UNIMPLEMENTED_PAID', message: 'paid 路由首轮未实现；sessionId 不可由请求体任意指定' } });
        return;
      }
      const result = await transport.translate(maskedText, {
        targetLang: String(payload.targetLang ?? 'zh'), provider,
        confirmOutbound: true, confirmPaid: payload.confirmPaid === true, sessionId: paid ? payload.sessionId : undefined,
      });
      send(res, 200, { ok: true, maskedText: result.text });
    } catch (error) {
      if (!res.headersSent) send(res, 502, { error: { code: error?.code ?? 'BRIDGE_FAILED', message: error?.message } });
    } finally { clearTimeout(timer); }
  };
}
