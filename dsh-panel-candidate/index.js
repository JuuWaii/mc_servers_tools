// Candidate DSH Host entry (inactive; never installed by this work).
//
// Exact installed APIs used:
// - ctx.get('connection').fetch.register: exact owner-only Fetch routes.
// - ctx.get('credentials').readRecord/modifyRecord/deleteRecord: branded
//   CredentialKey records; token lives only in a GrantRecord payload.
// - ctx.get('webServer').getOrigin when configured owner origin is omitted.
//
// Config (all non-secret, all required when enabled): backendOrigin, allowedOwnerOrigin, caPem,
// expectedSpkiSha256. Optional `toolEnabled: true` additionally registers the read-only
// `mc_panel_read_diagnostic` Agent tool only when `allowedAgentIds` lists exact DSH
// Agent/Session ids; it is default off, hidden from every other agent, and never
// mutates. No token/secrets or grant-key override are read from config/logs.
// The Host entry registers the detached owner enrollment POST and the two
// read-only sidebar DTO GETs. It does not install/enable anything by itself.
import { createPanelRedeemBridge } from './lib/redeem-bridge.mjs';
import { createHostEnrollmentService } from './lib/enrollment.mjs';
import { createSidebarDtoAdapter } from './lib/sidebar-dto.mjs';
import { createPanelDiagnosticTool, PANEL_GRANT_KEY } from './lib/diagnostic.mjs';
import { pinnedTlsRequest } from './lib/pinned-tls.mjs';

const ROUTE_PREFIX = '/api/mc-tools-candidate';

export function apply(ctx, config = {}) {
  if (config.enabled !== true) return; // explicit allow; default off
  const connection = ctx.get?.('connection');
  const credentials = ctx.get?.('credentials');
  if (connection === undefined || credentials === undefined) return;

  const backendOrigin = typeof config.backendOrigin === 'string' ? config.backendOrigin : '';
  // Explicit owner origin is required; no webServer fallback if it is unavailable.
  const allowedOwnerOrigin = typeof config.allowedOwnerOrigin === 'string' ? config.allowedOwnerOrigin : '';
  const caPem = config.caPem;
  const expectedSpkiSha256 = typeof config.expectedSpkiSha256 === 'string' ? config.expectedSpkiSha256 : '';
  if (backendOrigin === '' || allowedOwnerOrigin === '' || caPem === undefined || expectedSpkiSha256 === '') return;

  const tools = ctx.get?.('tools');
  const allowedAgentIds = Array.isArray(config.allowedAgentIds) && config.allowedAgentIds.length <= 50
    && config.allowedAgentIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256 && id.trim() === id)
    ? config.allowedAgentIds : [];
  // Fail closed: no exact agent/session allowlist means no tool registration.
  if (config.toolEnabled === true && allowedAgentIds.length > 0 && tools !== undefined && typeof tools.register === 'function') {
    ctx.effect(() => createPanelDiagnosticTool({
      tools, credentials, allowedAgentIds, backendOrigin, ca: caPem, expectedSpkiSha256,
      request: pinnedTlsRequest, grantKey: PANEL_GRANT_KEY,
    }).dispose, 'mc-panel-candidate: read-only diagnostic tool');
  }

  ctx.effect(() => {
    const bridge = createPanelRedeemBridge({
      backendOrigin, ca: caPem, expectedSpkiSha256,
      request: pinnedTlsRequest,
    });
    const enrollment = createHostEnrollmentService({
      connection, credentials, redeem: bridge,
      allowedOwnerOrigin, backendOrigin, route: `${ROUTE_PREFIX}/enroll`,
    });
    let dto;
    try {
      dto = createSidebarDtoAdapter({
        connection, credentials, allowedOwnerOrigin,
        backendOrigin, ca: caPem, expectedSpkiSha256, request: pinnedTlsRequest,
        instancesPath: `${ROUTE_PREFIX}/instances`, metaPath: `${ROUTE_PREFIX}/meta`,
      });
    } catch (error) {
      void enrollment.dispose();
      throw error;
    }
    return () => {
      void enrollment.dispose();
      void dto.dispose();
    };
  }, 'mc-panel-candidate: owner enrollment + sidebar DTO');
}
