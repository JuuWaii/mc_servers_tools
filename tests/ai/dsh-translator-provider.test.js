import test from 'node:test';
import assert from 'node:assert/strict';
import { createDshTranslatorTransport } from '../../dsh-bundle/translator-provider.js';
import { maskText, unmaskText } from '../../backend/ai/src/tokens.js';
import { redactString } from '../../backend/ai/src/redact.js';

const translateCJK = (text) => text.replace(/[\u4e00-\u9fff]/g, '译');

function fakeTranslator({ routes = ['google', 'bing', 'deepseek-account', 'deepseek-official'], transform = translateCJK } = {}) {
  const calls = [];
  return {
    calls,
    async availableProviders() {
      return routes;
    },
    resolve(request) {
      calls.push({ kind: 'resolve', request });
      return { ...request };
    },
    async translate(spec, signal) {
      calls.push({ kind: 'translate', spec });
      if (signal?.aborted) throw new Error('aborted');
      return transform(spec.text);
    },
    // cotTranslation must never be touched by R7.
    get cotTranslation() {
      throw new Error('cotTranslation must not be used for R7 config translation');
    },
  };
}

const guard = {
  mask: (text) => maskText(text),
  unmask: (text, tokens) => unmaskText(text, tokens),
  redact: (text) => redactString(text),
  checkBudget: (text) => { if (text.length > 10000) throw new Error('budget'); },
};

test('anonymous provider receives masked+redacted text and restores tokens', async () => {
  const translator = fakeTranslator();
  const transport = createDshTranslatorTransport({ translator, guard });
  const source = '欢迎 %s 加入服务器，联系 admin@example.com';
  const result = await transport.translate(source, { targetLang: 'zh', provider: 'bing', confirmOutbound: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.via, 'dsh');
  assert.ok(result.text.includes('%s'), 'placeholder restored');
  assert.ok(!result.text.includes('admin@example.com'), 'email never sent/returned');
  const sent = translator.calls.find((call) => call.kind === 'translate').spec.text;
  assert.ok(sent.includes('⟦T0⟧'), 'masked sentinel sent instead of %s');
  assert.ok(sent.includes('<REDACTED:EMAIL>'), 'email redacted before transport');
  assert.ok(!sent.includes('%s'), 'raw token never sent');
});

test('paid route requires explicit consent and a session id', async () => {
  const translator = fakeTranslator();
  const transport = createDshTranslatorTransport({ translator, guard });
  await assert.rejects(
    () => transport.translate('你好', { targetLang: 'zh', provider: 'deepseek-account', confirmOutbound: true }),
    (e) => e.code === 'PAID_CONSENT_REQUIRED',
  );
  await assert.rejects(
    () => transport.translate('你好', { targetLang: 'zh', provider: 'deepseek-account', confirmOutbound: true, confirmPaid: true }),
    (e) => e.code === 'PAID_SESSION_REQUIRED',
  );
  assert.equal(translator.calls.length, 0, 'nothing is sent before consent + session');
  const result = await transport.translate('你好', {
    targetLang: 'zh', provider: 'deepseek-account', confirmOutbound: true, confirmPaid: true, sessionId: 'session-1',
  });
  assert.equal(result.ok, true);
  const spec = translator.calls.find((call) => call.kind === 'translate').spec;
  assert.equal(spec.provider, 'deepseek-account');
  assert.equal(spec.sessionId, 'session-1');
});

test('anonymous routes still require explicit first-outbound consent', async () => {
  const translator = fakeTranslator();
  const transport = createDshTranslatorTransport({ translator, guard });
  await assert.rejects(
    () => transport.translate('你好', { targetLang: 'zh', provider: 'google' }),
    (e) => e.code === 'OUTBOUND_CONSENT_REQUIRED',
  );
  assert.equal(translator.calls.length, 0, 'no request before consent');
  const result = await transport.translate('你好', { targetLang: 'zh', provider: 'google', confirmOutbound: true });
  assert.equal(result.ok, true);
  const spec = translator.calls.find((call) => call.kind === 'translate').spec;
  assert.equal(spec.sessionId, undefined);
});

test('cotTranslation is never used', async () => {
  const translator = fakeTranslator();
  const transport = createDshTranslatorTransport({ translator, guard });
  await transport.translate('你好', { targetLang: 'zh', provider: 'bing', confirmOutbound: true });
  assert.equal(translator.calls.every((call) => call.kind !== 'cot'), true);
  assert.throws(() => translator.cotTranslation, /must not be used/);
});

test('unknown route is rejected without calling the service', async () => {
  const translator = fakeTranslator();
  const transport = createDshTranslatorTransport({ translator, guard });
  await assert.rejects(
    () => transport.translate('你好', { targetLang: 'zh', provider: 'unknown', confirmOutbound: true }),
    (e) => e.code === 'UNSUPPORTED_PROVIDER',
  );
  assert.equal(translator.calls.length, 0);
});

test('a translator that drops a sentinel fails closed', async () => {
  const translator = fakeTranslator({ transform: (text) => text.replace(/⟦T\d+⟧/, '') });
  const transport = createDshTranslatorTransport({ translator, guard });
  await assert.rejects(
    () => transport.translate('你好 %s', { targetLang: 'zh', provider: 'bing', confirmOutbound: true }),
    (e) => e.code === 'TOKEN_INTEGRITY',
  );
});

test('available providers expose paid flags without reading account tokens', async () => {
  const translator = fakeTranslator();
  const transport = createDshTranslatorTransport({ translator, guard });
  const list = await transport.availableProviders();
  assert.deepEqual(list, [
    { provider: 'google', paid: false },
    { provider: 'bing', paid: false },
    { provider: 'deepseek-account', paid: true },
    { provider: 'deepseek-official', paid: true },
  ]);
});
