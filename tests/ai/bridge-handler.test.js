import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createDshBridgeHandler } from '../../dsh-bundle/bridge-handler.js';

const TOKEN = 'test-bridge-token';
const calls = [];
const transport = {
  async translate(text, options) { calls.push({ text, options }); return { text: text.replace(/你好/g, '译好') }; },
};
const handler = createDshBridgeHandler({
  allowedHosts: ['127.0.0.1:PORT', 'localhost:PORT'], allowedOrigins: [], transport,
  getToken: async () => TOKEN,
});

function start() {
  const server = http.createServer((req, res) => {
    req.headers.host = '127.0.0.1:PORT';
    handler(req, res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  })));
}
const post = (base, body, headers = {}) => fetch(`${base}/mc-tools/ai/dsh-bridge`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, host: '127.0.0.1:PORT', ...headers },
  body: JSON.stringify(body),
});

test('valid masked translation returns maskedText', async () => {
  const server = await start();
  try {
    const res = await post(server.base, { maskedText: '你好 ⟦T0⟧ %s', targetLang: 'zh', provider: 'bing', confirmOutbound: true });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.maskedText, '译好 ⟦T0⟧ %s');
    assert.equal(calls.at(-1).options.confirmOutbound, true);
    assert.equal(calls.at(-1).options.sessionId, undefined);
  } finally { await server.close(); }
});

test('rejects bad token, cross-origin and missing consent', async () => {
  const server = await start();
  try {
    assert.equal((await post(server.base, { maskedText: '你好', confirmOutbound: true }, { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await post(server.base, { maskedText: '你好', confirmOutbound: true }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(server.base, { maskedText: '你好', confirmOutbound: true }, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post(server.base, { maskedText: '你好', targetLang: 'zh', provider: 'bing' })).status, 428);
    assert.equal((await post(server.base, { maskedText: '你好', targetLang: 'zh', provider: 'deepseek-account', confirmOutbound: true })).status, 501);
  } finally { await server.close(); }
});

test('paid route is explicitly unimplemented in round 1', async () => {
  const server = await start();
  try {
    const res = await post(server.base, { maskedText: '你好', targetLang: 'zh', provider: 'deepseek-account', confirmOutbound: true, confirmPaid: true, sessionId: 'session-x' });
    assert.equal(res.status, 501);
    assert.equal(calls.some((c) => c.options.provider === 'deepseek-account'), false);
  } finally { await server.close(); }
});

test('oversized body, empty source and GET are rejected', async () => {
  const server = await start();
  try {
    assert.equal((await post(server.base, { maskedText: 'x'.repeat(70000), confirmOutbound: true })).status, 413);
    assert.equal((await post(server.base, { maskedText: '', confirmOutbound: true })).status, 400);
    const get = await fetch(`${server.base}/mc-tools/ai/dsh-bridge`, { headers: { host: '127.0.0.1:PORT' } });
    assert.equal(get.status, 405);
  } finally { await server.close(); }
});

test('non-loopback socket is refused before token check', async () => {
  let status = 0;
  const res = { headersSent: false, writeHead(s) { status = s; this.headersSent = true; return this; }, end() {} };
  await handler({ method: 'POST', socket: { remoteAddress: '10.1.2.3' }, headers: { host: '127.0.0.1:PORT' } }, res);
  assert.equal(status, 403);
});

test('index registers the bridge with the official webServer option shape', () => {
  const source = readFileSync(new URL('../../dsh-bundle/index.js', import.meta.url), 'utf8');
  assert.match(source, /webServer\.register\(\{ kind: 'exact', path: '\/mc-tools\/ai\/dsh-bridge', handler: bridgeHandler \}\)/);
});
