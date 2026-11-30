import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseProviderReadiness, LOCAL_TEST_PROVENANCE } from './provider-readiness.mjs';

const validConfig = { ai: { baseURL: 'http://127.0.0.1:43210/v1', model: 'mock-model', apiKeyEnv: 'MC001_TEST_AI_KEY' } };
const env = { MC001_TEST_AI_KEY: 'test-local-nonsecret-key' };

test('readiness requires explicit confirm and local test provenance', () => {
  assert.equal(diagnoseProviderReadiness({ config: validConfig, env }).ready, false);
  assert.equal(diagnoseProviderReadiness({ config: validConfig, env, confirmOutbound: true }).ready, false);
  assert.equal(diagnoseProviderReadiness({ config: validConfig, env, confirmOutbound: true, provenance: 'production' }).reasons.some((r) => r.code === 'TEST_PROVENANCE_REQUIRED'), true);
  const ready = diagnoseProviderReadiness({ config: validConfig, env, confirmOutbound: true, provenance: LOCAL_TEST_PROVENANCE });
  assert.equal(ready.ready, true);
  assert.equal(ready.testOnly, true);
  assert.equal(ready.baseURL, 'http://127.0.0.1:43210/v1');
  assert.equal(ready.model, 'mock-model');
  assert.equal(ready.auth.masked, 'test-***');
  assert.equal(JSON.stringify(ready).includes('test-local-nonsecret-key'), false, 'raw fixture key is not reported');
});

test('readiness rejects remote/cloud, missing port/key/env, and non-test key', () => {
  const base = { ...validConfig, ai: { ...validConfig.ai } };
  const cases = [
    [{ ...base, ai: { ...base.ai, baseURL: 'https://api.example.com/v1' } }, 'NON_LOOPBACK_PROVIDER'],
    [{ ...base, ai: { ...base.ai, baseURL: 'http://127.0.0.1/v1' } }, 'EXPLICIT_PORT_REQUIRED'],
    [{ ...base, ai: { ...base.ai, apiKeyEnv: 'MISSING_KEY' } }, 'NON_SECRET_TEST_KEY_REQUIRED'],
    [{ ...base, ai: { ...base.ai, model: '' } }, 'MODEL_REQUIRED'],
    [{ ...base, ai: { ...base.ai, baseURL: 'http://user:pass@127.0.0.1:43210/v1' } }, 'URL_CREDENTIALS_REJECTED'],
  ];
  for (const [config, code] of cases) {
    const result = diagnoseProviderReadiness({ config, env, confirmOutbound: true, provenance: LOCAL_TEST_PROVENANCE });
    assert.equal(result.ready, false, code);
    assert.ok(result.reasons.some((r) => r.code === code), code);
  }
});
