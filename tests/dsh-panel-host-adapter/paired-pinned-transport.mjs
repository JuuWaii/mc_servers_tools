// Round15 detached compatibility spike: Host binding + hardened pinned TLS.
//
// This file is deliberately under tests/: it is a spike, not a production client
// and not exported by any bundle. It does NOT fall back to plaintext HTTP, does not
// accept arbitrary URLs/paths, and does not activate a plugin/profile/listener.
//
// Binding separation:
// - Caller supplies approvedTrust (one-off local CA PEM + exact leaf SPKI + exact
//   https loopback URL). This is the local-owner ceremony's public trust material.
// - The credentials grant stores only the expected URL, CA/leaf SPKI fingerprints,
//   token, expiry, ACL and a one-time ceremony code HASH; raw CA PEM lives in the
//   trusted caller, never in the grant/public state. Every read re-checks the grant
//   against approvedTrust before any Authorization is constructed.
import { X509Certificate, createHash } from 'node:crypto';
import { pinnedTlsRequest, spkiPinForCertificate } from './pinned-tls.mjs';
import { PANEL_GRANT_KEY, PANEL_CREDENTIAL_CLASS, projectMeta, projectInstance } from './adapter.mjs';

const PIN_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[0-9a-f]{32}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const URL_TEXT_RE = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/?$/;
const MAX_BODY = 1024 * 1024;

export class PairedTransportError extends Error {
  constructor(code, message = code) { super(message); this.name = 'PairedTransportError'; this.code = code; }
}

function sha256Hex(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }

/** Strict preapproved URL: https, loopback 127.0.0.1, explicit private port, no path/query. */
export function assertApprovedBackendUrl(value) {
  if (typeof value !== 'string') throw new PairedTransportError('BAD_APPROVED_URL');
  const match = URL_TEXT_RE.exec(value);
  if (match === null) throw new PairedTransportError('BAD_APPROVED_URL');
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new PairedTransportError('BAD_APPROVED_URL');
  return `https://127.0.0.1:${port}`;
}

function normalizeTrust({ backendUrl, caPem, caSpkiSha256, leafSpkiSha256 } = {}) {
  const url = assertApprovedBackendUrl(backendUrl);
  if (typeof caPem !== 'string' || caPem.length === 0) throw new PairedTransportError('BAD_APPROVED_CA');
  let cert;
  try { cert = new X509Certificate(caPem); } catch { throw new PairedTransportError('BAD_APPROVED_CA'); }
  if (!cert.ca) throw new PairedTransportError('BAD_APPROVED_CA');
  const actualCaPin = spkiPinForCertificate(cert);
  if (typeof caSpkiSha256 !== 'string' || !PIN_RE.test(caSpkiSha256) || caSpkiSha256 !== actualCaPin) {
    throw new PairedTransportError('BAD_APPROVED_CA_PIN');
  }
  if (typeof leafSpkiSha256 !== 'string' || !PIN_RE.test(leafSpkiSha256)) throw new PairedTransportError('BAD_APPROVED_LEAF_PIN');
  return Object.freeze({ backendUrl: url, caPem, caSpkiSha256, leafSpkiSha256 });
}

function normalizeInstanceIds(instanceIds) {
  if (!Array.isArray(instanceIds) || instanceIds.length === 0 || instanceIds.length > 50) throw new PairedTransportError('BAD_INSTANCE_IDS');
  const out = [];
  for (const id of instanceIds) {
    if (typeof id !== 'string' || !UUID_RE.test(id) || id !== id.toLowerCase()) throw new PairedTransportError('BAD_INSTANCE_IDS');
    if (out.includes(id)) throw new PairedTransportError('BAD_INSTANCE_IDS');
    out.push(id);
  }
  return out;
}

function validateBinding(payload, approvedTrust, now) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new PairedTransportError('BINDING_CORRUPT');
  const keys = Object.keys(payload).sort().join(',');
  const expectedKeys = ['backendUrl', 'caSpkiSha256', 'codeHash', 'credentialClass', 'expiresAtMs', 'instanceIds', 'leafSpkiSha256', 'token', 'version'].sort().join(',');
  if (keys !== expectedKeys) throw new PairedTransportError('BINDING_CORRUPT');
  if (payload.version !== 1 || payload.credentialClass !== PANEL_CREDENTIAL_CLASS) throw new PairedTransportError('BINDING_CORRUPT');
  if (payload.backendUrl !== approvedTrust.backendUrl) throw new PairedTransportError('BINDING_TRUST_MISMATCH');
  if (payload.caSpkiSha256 !== approvedTrust.caSpkiSha256) throw new PairedTransportError('BINDING_TRUST_MISMATCH');
  if (payload.leafSpkiSha256 !== approvedTrust.leafSpkiSha256) throw new PairedTransportError('BINDING_TRUST_MISMATCH');
  if (typeof payload.codeHash !== 'string' || !PIN_RE.test(payload.codeHash)) throw new PairedTransportError('BINDING_CORRUPT');
  if (typeof payload.token !== 'string' || !TOKEN_RE.test(payload.token)) throw new PairedTransportError('BINDING_CORRUPT');
  if (!Number.isInteger(payload.expiresAtMs) || payload.expiresAtMs <= now()) throw new PairedTransportError('BINDING_EXPIRED');
  if (!Array.isArray(payload.instanceIds) || payload.instanceIds.length === 0 || payload.instanceIds.length > 50) throw new PairedTransportError('BINDING_CORRUPT');
  for (const id of payload.instanceIds) if (typeof id !== 'string' || !UUID_RE.test(id) || id !== id.toLowerCase()) throw new PairedTransportError('BINDING_CORRUPT');
  return payload;
}

/**
 * @param {object} options
 * @param {object} options.credentials  readRecord/modifyRecord/deleteRecord (no refs)
 * @param {{backendUrl:string, caPem:string, caSpkiSha256:string, leafSpkiSha256:string}} options.approvedTrust
 * @param {Function} [options.request]  injected for unit shims; default pinnedTlsRequest
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.now]
 */
export function createPairedPinnedTransport({ credentials, approvedTrust, request = pinnedTlsRequest, timeoutMs = 5000, now = () => Date.now() } = {}) {
  if (credentials === undefined || typeof credentials.readRecord !== 'function' || typeof credentials.modifyRecord !== 'function' || typeof credentials.deleteRecord !== 'function') {
    throw new PairedTransportError('BAD_CREDENTIALS');
  }
  if (typeof request !== 'function') throw new PairedTransportError('BAD_REQUEST');
  const trust = normalizeTrust(approvedTrust);
  const port = new URL(trust.backendUrl).port;

  async function readBinding() {
    const record = await credentials.readRecord(PANEL_GRANT_KEY);
    if (record === undefined) return null;
    if (record.kind !== 'grant' || record.payload === undefined) throw new PairedTransportError('BINDING_CORRUPT');
    return validateBinding(record.payload, trust, now);
  }

  async function saveBinding({ code, token, expiresAtMs, instanceIds } = {}) {
    if (typeof code !== 'string' || !CODE_RE.test(code)) throw new PairedTransportError('BAD_CEREMONY_CODE');
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new PairedTransportError('BAD_TOKEN');
    if (!Number.isInteger(expiresAtMs) || expiresAtMs <= now()) throw new PairedTransportError('BAD_EXPIRY');
    const ids = normalizeInstanceIds(instanceIds);
    const codeHash = sha256Hex(code);
    const payload = Object.freeze({
      version: 1,
      token,
      expiresAtMs,
      instanceIds: Object.freeze(ids),
      credentialClass: PANEL_CREDENTIAL_CLASS,
      backendUrl: trust.backendUrl,
      caSpkiSha256: trust.caSpkiSha256,
      leafSpkiSha256: trust.leafSpkiSha256,
      codeHash,
    });
    const result = await credentials.modifyRecord(PANEL_GRANT_KEY, async (current) => {
      if (current !== undefined && current?.kind !== 'grant') throw new PairedTransportError('BINDING_CONFLICT');
      return Object.freeze({ kind: 'grant', payload });
    });
    if (result === undefined || result.kind !== 'grant') throw new PairedTransportError('BINDING_WRITE_FAILED');
    return { configured: true, backendUrl: trust.backendUrl, caSpkiSha256: trust.caSpkiSha256, leafSpkiSha256: trust.leafSpkiSha256, instanceCount: ids.length };
  }

  async function clearBinding() {
    await credentials.deleteRecord(PANEL_GRANT_KEY);
    return { configured: false };
  }

  async function publicState() {
    const record = await credentials.readRecord(PANEL_GRANT_KEY);
    if (record === undefined) return { configured: false };
    try {
      const binding = validateBinding(record.payload, trust, now);
      return {
        configured: true, backendUrl: binding.backendUrl, caSpkiSha256: binding.caSpkiSha256,
        leafSpkiSha256: binding.leafSpkiSha256, expiresAtMs: binding.expiresAtMs,
        instanceCount: binding.instanceIds.length,
      };
    } catch (error) {
      return { configured: true, error: error.code ?? 'BINDING_CORRUPT' };
    }
  }

  async function callAllowed(path) {
    const binding = await readBinding();
    if (binding === null) throw new PairedTransportError('BINDING_NOT_CONFIGURED');
    // URL comes only from the validated binding/approvedTrust; path is a fixed
    // constant chosen by the public method, never caller input.
    const result = await request({
      expectedSpkiSha256: binding.leafSpkiSha256,
      ca: trust.caPem,
      host: '127.0.0.1',
      port: Number(port),
      path,
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${binding.token}` },
      timeoutMs,
    });
    if (result === undefined || result.status !== 200) throw new PairedTransportError('BACKEND_STATUS');
    if (Buffer.byteLength(result.body) > MAX_BODY) throw new PairedTransportError('BACKEND_TOO_LARGE');
    try { return JSON.parse(result.body); } catch { throw new PairedTransportError('BACKEND_INVALID'); }
  }

  return {
    backendOrigin: trust.backendUrl,
    saveBinding,
    clearBinding,
    readBinding,
    publicState,
    async meta() { return projectMeta(await callAllowed('/api/v1/panel/meta')); },
    async listInstances() {
      const body = await callAllowed('/api/v1/panel/instances');
      if (!Array.isArray(body?.items)) throw new PairedTransportError('BACKEND_INVALID');
      const binding = await readBinding();
      const allowed = new Set(binding.instanceIds);
      return { items: body.items.filter((item) => typeof item?.id === 'string' && allowed.has(item.id)).slice(0, 200).map(projectInstance) };
    },
    async getInstance(instanceId) {
      if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId) || instanceId !== instanceId.toLowerCase()) throw new PairedTransportError('BAD_INSTANCE_ID');
      const binding = await readBinding();
      if (binding === null) throw new PairedTransportError('BINDING_NOT_CONFIGURED');
      if (!binding.instanceIds.includes(instanceId)) throw new PairedTransportError('INSTANCE_FORBIDDEN');
      return projectInstance(await callAllowed(`/api/v1/panel/instances/${instanceId}`));
    },
  };
}
