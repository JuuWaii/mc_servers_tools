// Minimal pinned-TLS client (Round14 detached prototype).
//
// Goal: ordinary PKI validation of an explicit one-off local CA, plus exact leaf
// SPKI pin, on the SAME connection, BEFORE any Authorization/body is written.
// No custom challenge, no plugin, no production listener/profile/credentials.
// This file lives under tests/ deliberately; do not import it from production code.
//
// Ordering is deliberate:
// 1) tls.connect() with rejectUnauthorized:true and the explicit CA.
// 2) checkServerIdentity() performs PKI hostname validation AND exact SPKI pin;
//    a mismatch fails the handshake before HTTP exists.
// 3) secureConnect re-checks the peer pin, and only then is an https.request
//    created over that already-secured socket. Headers/body are therefore never
//    enqueued before verified TLS.
// One per-request https.Agent only, no keep-alive/pooling/resumption, no redirect following, no trust disable.
import tls from 'node:tls';
import https from 'node:https';
import { X509Certificate, createHash } from 'node:crypto';
import net from 'node:net';

export class PinnedTlsError extends Error {
  constructor(code, message = code) { super(message); this.name = 'PinnedTlsError'; this.code = code; }
}

const PIN_RE = /^[0-9a-f]{64}$/;

function sha256Hex(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/** SHA-256 of the DER SubjectPublicKeyInfo for a PEM/DER certificate. */
export function spkiPinForCertificate(certPemOrDer) {
  const cert = certPemOrDer instanceof X509Certificate ? certPemOrDer : new X509Certificate(certPemOrDer);
  return sha256Hex(cert.publicKey.export({ type: 'spki', format: 'der' }));
}

/** Same pin from the peer certificate object passed to checkServerIdentity. */
export function spkiPinForPeerCertificate(peer) {
  if (peer === null || peer === undefined || peer.raw === undefined) throw new PinnedTlsError('PEER_CERT_MISSING');
  return spkiPinForCertificate(Buffer.from(peer.raw));
}

function normalizePin(value) {
  if (typeof value !== 'string' || !PIN_RE.test(value)) throw new PinnedTlsError('BAD_EXPECTED_PIN');
  return value;
}

/**
 * Send over the one already-verified TLS socket via a per-request https.Agent.
 * Agent.createConnection returns that socket only after the caller has verified
 * CA/hostname/SPKI in checkServerIdentity AND secureConnect. Node's tested HTTP
 * client parses the response; the request object is created only inside
 * secureConnect, so headers/body cannot be enqueued before verification.
 */
function socketRequest(socket, { host, port, path, method, headers, body }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => socket;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      try { agent.destroy(); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      fn(value);
    };
    let req;
    try {
      req = https.request({ host, port, path, method, headers, agent }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          finish(reject, new PinnedTlsError('PINNED_REDIRECT'));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > 1024 * 1024) { finish(reject, new PinnedTlsError('RESPONSE_TOO_LARGE')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => finish(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (error) => finish(reject, error));
      });
    } catch (error) { finish(reject, error); return; }
    req.on('error', (error) => finish(reject, error));
    req.end(body);
  });
}

/**
 * Perform one HTTPS request only after CA/hostname/SPKI pin verification.
 * @param {object} o
 * @param {string} o.expectedSpkiSha256 exact leaf SPKI sha256 (hex)
 * @param {string|Buffer|Array} o.ca explicit one-off local CA PEM(s)
 * @param {string} [o.host='127.0.0.1']
 * @param {number} o.port
 * @param {string} [o.path='/']
 * @param {string} [o.method='GET']
 * @param {object} [o.headers]
 * @param {string|Buffer} [o.body]
 * @param {string} [o.servername] TLS SNI/name to validate; defaults to host
 * @param {number} [o.timeoutMs=5000]
 */
export function pinnedTlsRequest({ expectedSpkiSha256, ca, host = '127.0.0.1', port, path = '/', method = 'GET', headers = {}, body, servername, timeoutMs = 5000 }) {
  const pin = normalizePin(expectedSpkiSha256);
  if (ca === undefined || ca === null) throw new PinnedTlsError('BAD_CA');
  if (!net.isIP(host) && host !== 'localhost') throw new PinnedTlsError('BAD_HOST');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PinnedTlsError('BAD_PORT');
  if (typeof path !== 'string' || !path.startsWith('/')) throw new PinnedTlsError('BAD_PATH');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new PinnedTlsError('BAD_TIMEOUT');
  const name = servername ?? host;
  const outgoingHeaders = { ...headers };

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      fn(value);
    };
    const socket = tls.connect({
      host, port,
      ca,
      rejectUnauthorized: true,
      servername: name,
      // Never resume a previous TLS session: isolation > handshake savings here.
      session: undefined,
      checkServerIdentity: (hostname, peer) => {
        // Ordinary PKI hostname validation first.
        const hostnameError = tls.checkServerIdentity(hostname, peer);
        if (hostnameError) return hostnameError;
        let actual;
        try { actual = spkiPinForPeerCertificate(peer); } catch { return new PinnedTlsError('PEER_CERT_MISSING'); }
        if (actual !== pin) return new PinnedTlsError('PIN_MISMATCH');
        return undefined;
      },
    });
    socket.once('error', (error) => finish(reject, error));
    timer = setTimeout(() => {
      socket.destroy();
      finish(reject, new PinnedTlsError('TLS_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();
    socket.once('secureConnect', async () => {
      try {
        const peer = socket.getPeerCertificate(true);
        if (spkiPinForPeerCertificate(peer) !== pin) throw new PinnedTlsError('PIN_MISMATCH');
        if (socket.isSessionReused?.()) throw new PinnedTlsError('TLS_SESSION_REUSED');
        const result = await socketRequest(socket, { host, port, path, method, headers: outgoingHeaders, body });
        socket.destroy();
        finish(resolve, result);
      } catch (error) {
        socket.destroy();
        finish(reject, error);
      }
    });
  });
}
