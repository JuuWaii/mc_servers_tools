import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAction, assertInstanceId, assertOutboundConfirmed, createHostGuard, createHostPlanStore,
  readJsonCapped, validateBackendURL,
} from '../../dsh-bundle/host-contract.js';

test('action allowlist and dangerous confirmation', () => {
  assert.equal(assertAction('start'), 'start');
  assert.throws(() => assertAction('shell'), (e) => e.code === 'ACTION_NOT_ALLOWED');
  assert.throws(() => assertAction('kill'), (e) => e.code === 'DANGEROUS_CONFIRM_REQUIRED');
  assert.equal(assertAction('kill', { confirmDangerous: true }), 'kill');
  assert.throws(() => assertAction('save-off'), (e) => e.code === 'DANGEROUS_CONFIRM_REQUIRED');
});

test('instanceId is mandatory', () => {
  assert.equal(assertInstanceId('abc-1'), 'abc-1');
  for (const bad of ['', '../x', 'a/b', undefined]) {
    assert.throws(() => assertInstanceId(bad), (e) => e.code === 'INSTANCE_REQUIRED');
  }
});

test('backend URL: loopback ok, remote only explicit https', () => {
  assert.equal(validateBackendURL('http://127.0.0.1:7420'), 'http://127.0.0.1:7420');
  assert.equal(validateBackendURL('https://localhost:7420/'), 'https://localhost:7420');
  assert.throws(() => validateBackendURL('http://10.0.0.5:7420'), (e) => e.code === 'REMOTE_BACKEND_NOT_ALLOWED');
  assert.equal(validateBackendURL('https://mc.example.com', { allowRemoteHTTPS: true }), 'https://mc.example.com');
  assert.throws(() => validateBackendURL('http://127.0.0.1:7420/?token=x'), (e) => e.code === 'INVALID_BACKEND_URL');
  assert.throws(() => validateBackendURL('http://u:p@127.0.0.1:7420'), (e) => e.code === 'INVALID_BACKEND_URL');
});

test('every provider requires explicit first-outbound consent', () => {
  for (const provider of ['bing', 'google', 'deepseek-account']) {
    assert.throws(() => assertOutboundConfirmed({ provider }), (e) => e.code === 'OUTBOUND_CONSENT_REQUIRED');
    assert.doesNotThrow(() => assertOutboundConfirmed({ provider, confirmOutbound: true }));
  }
});

test('host plan store: client only sees plan id; hash/confirm enforced', () => {
  const store = createHostPlanStore();
  const id = store.put({ source: '你好', targetLang: 'zh' });
  assert.match(id, /^plan_/);
  assert.throws(() => store.get(id), (e) => e.code === 'CONFIRM_REQUIRED');
  store.confirm(id);
  assert.equal(store.get(id).source, '你好');
  assert.throws(() => store.get('plan_missing'), (e) => e.code === 'UNKNOWN_PLAN');
});

test('guard masks tokens and redacts emails/IPs', () => {
  const guard = createHostGuard();
  const { masked, tokens } = guard.mask('欢迎 %s，联系 a@b.com，路径 ./server.properties');
  assert.ok(masked.includes('⟦T0⟧'));
  const red = guard.redact(masked);
  assert.ok(red.value.includes('<REDACTED:EMAIL>'));
  assert.ok(!red.value.includes('a@b.com'));
  const restored = guard.unmask('译 ⟦T0⟧，路径 ⟦T1⟧', tokens);
  assert.equal(restored.ok, true);
  assert.equal(restored.text, '译 %s，路径 ./server.properties');
});

test('readJsonCapped stops over the byte cap', async () => {
  const ok = await readJsonCapped(new Response('{"a":1}'), 100);
  assert.equal(ok.a, 1);
  await assert.rejects(() => readJsonCapped(new Response('x'.repeat(500)), 100), (e) => e.code === 'RESPONSE_TOO_LARGE');
});
