// Test-only AI provider readiness diagnostics. NOT production code.
// It only describes an explicitly confirmed, loopback OpenAI-compatible mock and
// refuses remote/paid/cloud or non-fixture auth. No network calls are made.
export const LOCAL_TEST_PROVENANCE = 'local-test-mock';

export function diagnoseProviderReadiness({ config, env = process.env, confirmOutbound, provenance } = {}) {
  const reasons = [];
  if (confirmOutbound !== true) reasons.push({ code: 'OUTBOUND_CONFIRM_REQUIRED', detail: 'confirmOutbound must be explicitly true' });
  if (provenance !== LOCAL_TEST_PROVENANCE) reasons.push({ code: 'TEST_PROVENANCE_REQUIRED', detail: `provenance must be ${LOCAL_TEST_PROVENANCE}` });
  const ai = config?.ai ?? {};
  let url = null;
  try { url = new URL(String(ai.baseURL ?? '')); } catch { reasons.push({ code: 'BAD_BASE_URL', detail: 'ai.baseURL is not a URL' }); }
  if (url !== null) {
    if (url.protocol !== 'http:') reasons.push({ code: 'NON_LOOPBACK_PROVIDER', detail: 'test provider must be plain loopback http (no https/cloud)' });
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) reasons.push({ code: 'NON_LOOPBACK_PROVIDER', detail: 'host must be locale loopback' });
    if (url.port === '') reasons.push({ code: 'EXPLICIT_PORT_REQUIRED', detail: 'loopback test provider must use an explicit port' });
    if (url.username || url.password) reasons.push({ code: 'URL_CREDENTIALS_REJECTED', detail: 'no credentials in URL' });
  }
  if (typeof ai.model !== 'string' || ai.model.length === 0) reasons.push({ code: 'MODEL_REQUIRED', detail: 'ai.model is required' });
  if (typeof ai.apiKeyEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(ai.apiKeyEnv)) reasons.push({ code: 'KEY_ENV_REQUIRED', detail: 'ai.apiKeyEnv must name an env var' });
  const key = ai.apiKeyEnv ? env[ai.apiKeyEnv] : undefined;
  if (typeof key !== 'string' || !key.startsWith('test-')) reasons.push({ code: 'NON_SECRET_TEST_KEY_REQUIRED', detail: 'env value must be an explicit test-only key (test-*)' });
  if (reasons.length > 0) return { ready: false, reasons, testOnly: true, confirmOutbound: confirmOutbound === true, provenance: provenance ?? null };
  return {
    ready: true,
    testOnly: true,
    provenance: LOCAL_TEST_PROVENANCE,
    confirmOutbound: true,
    provider: 'openai-compatible',
    baseURL: url.toString().replace(/\/+$/, ''),
    model: ai.model,
    auth: { source: `env:${ai.apiKeyEnv}`, nonSecretFixture: true, masked: 'test-***' },
    reasons: [],
  };
}
