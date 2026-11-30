// R8 minimum product tool: authority-scoped, read-only panel diagnostic.
// Registration requires an exact non-empty allowedAgentIds allowlist; the tool
// is hidden from every other DSH Agent and execute re-checks the session
// principal before any credential/network access. It returns only the same
// validated sidebar DTO shapes, never grant metadata/bearer/backendOrigin.
import { buildSidebarInstancesDto, buildSidebarMetaDto } from './sidebar-dto.mjs';

export const PANEL_GRANT_KEY = 'mc-tools-candidate/panel-grant';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const PIN_RE = /^[0-9a-f]{64}$/;
const MAX_IDS = 50;
const MAX_BODY = 1024 * 1024;
const REQUEST_HEADERS = Object.freeze(['accept', 'authorization']);
const READ_METHOD = 'GET';

export class PanelDiagnosticError extends Error {
  constructor(code, message = code) { super(message); this.name = 'PanelDiagnosticError'; this.code = code; }
}
const fail = (code, message = code) => { throw new PanelDiagnosticError(code, message); };
const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
const staticUnpaired = () => ({ schema: 'mc-tools/panel-diagnostic@1', configured: false, status: 'unpaired', instances: null, meta: null });
const staticUnavailable = () => ({ schema: 'mc-tools/panel-diagnostic@1', configured: false, status: 'unavailable', instances: null, meta: null });
function normalizeAgentIds(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) fail('NO_AUTHORIZED_AGENTS');
  const out = [];
  for (const id of value) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 256 || out.includes(id)) fail('BAD_AGENT_ALLOWLIST');
    out.push(id);
  }
  return out.sort();
}
function parseJsonBody(result) {
  const body = result?.body;
  if (typeof body !== 'string' || body.length > MAX_BODY) fail('MALFORMED_BACKEND', 'panel backend response is not a bounded string');
  const contentType = result?.headers?.['content-type'];
  if (typeof contentType !== 'string' || !/^application\/json(?:;|$)/i.test(contentType)) fail('MALFORMED_BACKEND', 'panel backend response content-type is not JSON');
  try { return JSON.parse(body); } catch { fail('MALFORMED_BACKEND', 'panel backend response is not JSON'); }
}

/**
 * Register the concrete read-only diagnostic tool.
 * @param {object} options
 * @param {string[]} options.allowedAgentIds exact DSH Agent/Session ids; required.
 * @returns {{definition: object, dispose: () => void}}
 */
export function createPanelDiagnosticTool({ tools, credentials, allowedAgentIds, backendOrigin, ca, expectedSpkiSha256, request, grantKey = PANEL_GRANT_KEY, timeoutMs = 5000, clock = () => Date.now() } = {}) {
  if (tools === undefined || typeof tools.register !== 'function') fail('BAD_TOOLS', 'tools registry unavailable');
  if (credentials === undefined || typeof credentials.readRecord !== 'function') fail('BAD_CREDENTIALS');
  const authorized = new Set(normalizeAgentIds(allowedAgentIds));
  if (typeof backendOrigin !== 'string') fail('BAD_BACKEND_ORIGIN');
  if (ca === undefined || ca === null) fail('BAD_CA');
  if (typeof expectedSpkiSha256 !== 'string' || !PIN_RE.test(expectedSpkiSha256)) fail('BAD_FINGERPRINT');
  if (typeof request !== 'function') fail('BAD_REQUEST');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) fail('BAD_TIMEOUT');

  const origin = backendOrigin.replace(/\/$/, '');
  if (!/^https:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/.test(origin)) fail('BAD_BACKEND_ORIGIN');
  const originUrl = new URL(origin);
  const isAuthorized = (agent) => typeof agent?.id === 'string' && authorized.has(agent.id);

  async function readGrant() {
    const record = await credentials.readRecord(grantKey);
    if (record === undefined) return null;
    const payload = record?.payload;
    if (record?.kind !== 'grant' || payload === null || typeof payload !== 'object' || Array.isArray(payload)) fail('GRANT_INVALID');
    if (payload.version !== 1 || payload.credentialClass !== 'panel:read') fail('GRANT_INVALID');
    if (!Array.isArray(payload.scopes) || payload.scopes.length !== 1 || payload.scopes[0] !== 'panel:read') fail('GRANT_INVALID');
    if (typeof payload.token !== 'string' || !TOKEN_RE.test(payload.token)) fail('GRANT_INVALID');
    if (!Array.isArray(payload.allowedInstanceIds) || payload.allowedInstanceIds.length === 0 || payload.allowedInstanceIds.length > MAX_IDS) fail('GRANT_INVALID');
    if (new Set(payload.allowedInstanceIds).size !== payload.allowedInstanceIds.length) fail('GRANT_INVALID');
    for (const id of payload.allowedInstanceIds) if (typeof id !== 'string' || !UUID_RE.test(id) || id !== id.toLowerCase()) fail('GRANT_INVALID');
    if (payload.backendOrigin !== origin || payload.leafSpkiSha256 !== expectedSpkiSha256) fail('GRANT_INVALID');
    if (!Number.isInteger(payload.expiresAtMs) || payload.expiresAtMs <= clock()) fail('GRANT_EXPIRED');
    return payload;
  }

  async function get(path, token, signal) {
    const result = await request({
      expectedSpkiSha256, ca, host: '127.0.0.1', port: Number(originUrl.port), path, method: READ_METHOD,
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      timeoutMs, maxResponseBytes: MAX_BODY, signal,
    });
    for (const name of Object.keys(result ?? {})) {
      if (name !== 'status' && name !== 'headers' && name !== 'body') fail('MALFORMED_BACKEND', 'unexpected transport result field');
    }
    for (const name of Object.keys(result?.headers ?? {})) {
      if (!['content-type', 'content-length', 'cache-control', 'x-request-id', 'date', 'connection', 'keep-alive', 'transfer-encoding'].includes(name)) fail('MALFORMED_BACKEND', 'unexpected backend response header');
    }
    if (!result || result.status !== 200) fail('BACKEND_STATUS', 'panel backend rejected the read');
    return parseJsonBody(result);
  }

  const definition = {
    name: 'mc_panel_read_diagnostic',
    description: 'Read-only MC panel diagnostic for explicitly enumerated DSH agent sessions. Returns only the validated sidebar instance/meta DTOs for the panel grant scope. Never performs actions and never returns grant metadata or backend origin.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          schema: { type: 'string' },
          configured: { type: 'boolean' },
          status: { type: 'string', enum: ['ok', 'unpaired', 'unavailable'] },
          instances: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          meta: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        },
        required: ['schema', 'configured', 'status', 'instances', 'meta'],
        additionalProperties: false,
      },
      render: (_args, value) => text(value),
    },
    async execute(_args, exec) {
      if (!isAuthorized(exec?.agent)) return staticUnavailable();
      const payload = await readGrant();
      if (payload === null) return staticUnpaired();
      const signal = exec?.signal;
      const [metaBody, listBody] = await Promise.all([
        get('/api/v1/panel/meta', payload.token, signal),
        get('/api/v1/panel/instances', payload.token, signal),
      ]);
      const allowed = new Set(payload.allowedInstanceIds);
      let instances;
      let meta;
      try {
        instances = buildSidebarInstancesDto(listBody, allowed);
        meta = buildSidebarMetaDto(metaBody);
      } catch (error) {
        fail('MALFORMED_BACKEND', error?.message ?? 'sidebar DTO validation failed');
      }
      return { schema: 'mc-tools/panel-diagnostic@1', configured: true, status: 'ok', instances, meta };
    },
  };
  const disposer = tools.register(definition, { when: ({ agent }) => isAuthorized(agent) });
  return { definition, dispose: disposer };
}
