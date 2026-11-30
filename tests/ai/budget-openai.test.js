import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createBudget, createRateLimiter, withDeadline, sleep,
} from '../../backend/ai/src/budget.js';
import { createOpenAICompatible, validateBaseURL } from '../../backend/ai/src/openai.js';

function startServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    handler(req, res, body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseURL: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('budget is checked before any call is sent', () => {
  const budget = createBudget({ maxChars: 5, maxCalls: 2 });
  assert.throws(() => budget.reserve('123456'), (e) => e.code === 'BUDGET_EXCEEDED');
  assert.deepEqual(budget.snapshot(), { chars: 0, calls: 0, tokens: 0 });
  budget.reserve('12345');
  assert.equal(budget.snapshot().calls, 1);
});

test('rate limiter enforces a per-window cap', async () => {
  const limiter = createRateLimiter({ maxPerWindow: 1, windowMs: 60000 });
  await limiter.acquire();
  await assert.rejects(() => limiter.acquire(), (e) => e.code === 'RATE_LIMITED');
});

test('deadline aborts a long wait and preserves the timeout reason', async () => {
  const { signal } = withDeadline(undefined, 10);
  await assert.rejects(() => sleep(500, signal));
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason?.name, 'TimeoutError');
});

test('caller cancellation aborts promptly', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(() => sleep(500, controller.signal));
  assert.equal(controller.signal.aborted, true);
});

test('base URL validation rejects credentials in the URL', () => {
  assert.throws(() => validateBaseURL('http://api.example.com/v1?api_key=sk-1'), /URL token/);
  assert.throws(() => validateBaseURL('http://user:pass@api.example.com/v1'), /用户名\/密码/);
  assert.throws(() => validateBaseURL('ftp://api.example.com'), /http/);
  assert.doesNotThrow(() => validateBaseURL('https://api.example.com/v1'));
});

test('OpenAI-compatible adapter sends Authorization header and no URL token', async () => {
  const captured = {};
  const server = await startServer((req, res, body) => {
    captured.url = req.url;
    captured.auth = req.headers.authorization;
    captured.body = JSON.parse(body);
    const payload = JSON.parse(captured.body.messages[1].content.slice(captured.body.messages[1].content.indexOf('[')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload.map((item) => `译文:${item.text}`)) } }] }));
  });
  try {
    const adapter = createOpenAICompatible({ baseURL: server.baseURL, apiKey: 'sk-test-123', model: 'test-model', timeoutMs: 2000 });
    const out = await adapter.translateTexts(['你好'], { targetLang: 'zh' });
    assert.deepEqual(out, ['译文:你好']);
    assert.equal(captured.url, '/v1/chat/completions');
    assert.equal(captured.auth, 'Bearer sk-test-123');
    assert.ok(!captured.url.includes('sk-test-123'), 'key must not appear in URL');
    assert.equal(captured.body.model, 'test-model');
  } finally {
    await server.close();
  }
});

test('HTTP failures and bad JSON are structured errors', async () => {
  const server = await startServer((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"boom"}');
  });
  try {
    const adapter = createOpenAICompatible({ baseURL: server.baseURL, apiKey: 'k', model: 'm', timeoutMs: 2000 });
    await assert.rejects(() => adapter.translateTexts(['你好'], { targetLang: 'zh' }), (e) => e.code === 'HTTP_ERROR');
  } finally {
    await server.close();
  }
});

test('adapter times out with a TIMEOUT code', async () => {
  const server = await startServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '["x"]' } }] }));
    }, 300);
  });
  try {
    const adapter = createOpenAICompatible({ baseURL: server.baseURL, apiKey: 'k', model: 'm', timeoutMs: 30 });
    await assert.rejects(() => adapter.translateTexts(['你好'], { targetLang: 'zh' }), (e) => e.code === 'TIMEOUT');
  } finally {
    await server.close();
  }
});

test('caller cancellation is reported as CANCELLED', async () => {
  const server = await startServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '["x"]' } }] }));
    }, 300);
  });
  try {
    const adapter = createOpenAICompatible({ baseURL: server.baseURL, apiKey: 'k', model: 'm', timeoutMs: 2000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(() => adapter.translateTexts(['你好'], { targetLang: 'zh', signal: controller.signal }), (e) => e.code === 'CANCELLED');
  } finally {
    await server.close();
  }
});
