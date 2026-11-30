// R8 candidate bridge: real panel credential redeem route -> detached owner
// enrollment redeem interface. NOT mounted in dsh-bundle/index.js.
//
// Contract:
// - backendOrigin must be the exact config-owned https://127.0.0.1:<port>;
// - expectedSpkiSha256 is the exact preapproved leaf SPKI pin; the injected
//   pinned transport must verify CA + leaf before any pair code is sent;
// - the backend receives ONLY {code: pairCode, hostBinding}; fingerprint, origin
//   and ACL are never request-controlled;
// - the returned instanceIds are the daemon's ACL (immutable); this bridge has
//   no way for a caller to widen or replace them;
// - no plaintext HTTP fallback, no logging, no token/code in errors/URLs.
const PIN_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[0-9a-f]{32}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGIN_RE = /^https:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/;
const REDEEM_PATH = '/api/v1/auth/panel-credential/redeem';
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TTL_MS = 8 * 60 * 60 * 1000;
const PANEL_CLASS = 'panel:read';

export class PanelRedeemBridgeError extends Error {
  constructor(code, message = code) { super(message); this.name = 'PanelRedeemBridgeError'; this.code = code; }
}

function normalizeOrigin(value) {
  if (typeof value !== 'string' || !ORIGIN_RE.test(value)) throw new PanelRedeemBridgeError('BAD_BACKEND_ORIGIN');
  return value.replace(/\/$/, '');
}
function normalizePin(value) {
  if (typeof value !== 'string' || !PIN_RE.test(value)) throw new PanelRedeemBridgeError('BAD_FINGERPRINT');
  return value;
}
function normalizeIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) throw new PanelRedeemBridgeError('BAD_BACKEND_ACL');
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !UUID_RE.test(id) || id !== id.toLowerCase()) throw new PanelRedeemBridgeError('BAD_BACKEND_ACL');
    if (out.includes(id)) throw new PanelRedeemBridgeError('BAD_BACKEND_ACL');
    out.push(id);
  }
  return out.sort();
}

/**
 * @param {object} options
 * @param {string} options.backendOrigin exact https loopback daemon origin
 * @param {string|Buffer|Array} options.ca explicit one-off local CA PEM(s)
 * @param {string} options.expectedSpkiSha256 exact leaf SPKI pin
 * @param {(options: object) => Promise<{status:number, body:string}>} options.request
 *        pinned TLS transport (injected; must verify CA + exact leaf before send)
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxTtlMs=28800000]
 */
export function createPanelRedeemBridge({ backendOrigin, ca, expectedSpkiSha256, request, timeoutMs = 5000, maxTtlMs = MAX_TTL_MS } = {}) {
  const origin = normalizeOrigin(backendOrigin);
  const pin = normalizePin(expectedSpkiSha256);
  if (ca === undefined || ca === null || (typeof ca !== 'string' && !Buffer.isBuffer(ca) && !Array.isArray(ca))) throw new PanelRedeemBridgeError('BAD_CA');
  if (typeof request !== 'function') throw new PanelRedeemBridgeError('BAD_REQUEST');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new PanelRedeemBridgeError('BAD_TIMEOUT');
  if (!Number.isInteger(maxTtlMs) || maxTtlMs < 60_000 || maxTtlMs > MAX_TTL_MS) throw new PanelRedeemBridgeError('BAD_MAX_TTL');
  const parsed = new URL(origin);

  return async function redeem({ pairCode, hostBinding, expectedSpkiSha256: submittedPin, backendOrigin: submittedOrigin } = {}) {
    if (typeof pairCode !== 'string' || !CODE_RE.test(pairCode)) throw new PanelRedeemBridgeError('BAD_PAIR_CODE');
    if (typeof hostBinding !== 'string' || hostBinding.length === 0 || hostBinding.length > 128) throw new PanelRedeemBridgeError('BAD_HOST_BINDING');
    if (submittedPin !== undefined && normalizePin(submittedPin) !== pin) throw new PanelRedeemBridgeError('IDENTITY_MISMATCH');
    if (submittedOrigin !== undefined && normalizeOrigin(submittedOrigin) !== origin) throw new PanelRedeemBridgeError('IDENTITY_MISMATCH');
    let result;
    try {
      // Exact request names: backend `code` (not pairCode), `hostBinding`; no
      // fingerprint/origin/ACL are sent as request fields.
      result = await request({
        expectedSpkiSha256: pin,
        ca,
        host: '127.0.0.1',
        port: Number(parsed.port),
        path: REDEEM_PATH,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: pairCode, hostBinding }),
        timeoutMs,
      });
    } catch {
      throw new PanelRedeemBridgeError('REDEEM_FAILED');
    }
    if (result === undefined) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    if (result.status >= 300 && result.status < 400) throw new PanelRedeemBridgeError('REDIRECT_REJECTED');
    if (result.status !== 200 || typeof result.body !== 'string') throw new PanelRedeemBridgeError('REDEEM_FAILED');
    if (Buffer.byteLength(result.body) > MAX_RESPONSE_BYTES) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    const responseType = String(result.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (responseType !== 'application/json') throw new PanelRedeemBridgeError('REDEEM_FAILED');
    let payload;
    try { payload = JSON.parse(result.body); } catch { throw new PanelRedeemBridgeError('REDEEM_FAILED'); }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    if (typeof payload.token !== 'string' || !TOKEN_RE.test(payload.token)) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    if (typeof payload.credentialId !== 'string' || payload.credentialId.length === 0 || payload.credentialId.length > 128) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    if (payload.credentialClass !== PANEL_CLASS) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    if (!Array.isArray(payload.scopes) || payload.scopes.length !== 1 || payload.scopes[0] !== PANEL_CLASS) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    const now = Date.now();
    if (!Number.isInteger(payload.expiresAtMs) || payload.expiresAtMs <= now || payload.expiresAtMs > now + maxTtlMs) throw new PanelRedeemBridgeError('REDEEM_FAILED');
    let instanceIds;
    try { instanceIds = normalizeIds(payload.instanceIds); } catch { throw new PanelRedeemBridgeError('REDEEM_FAILED'); }
    // Return only the exact daemon ACL/class; no caller-supplied ACL can override it.
    return { token: payload.token, credentialId: payload.credentialId, credentialClass: PANEL_CLASS, scopes: [PANEL_CLASS], instanceIds, expiresAtMs: payload.expiresAtMs };
  };
}
