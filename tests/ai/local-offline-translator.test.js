// R7 actual local-only provider evidence. Opt-in: requires a running local
// Ollama at R7_OLLAMA_BASE (default loopback) and MC001_R7_LOCAL_OLLAMA=1.
// No account, no paid route, no external network; synthetic text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const packagedApp = process.env.MC001_R7_TEST_APP;
if (packagedApp) {
  assert.equal(fs.realpathSync(process.execPath), path.join(fs.realpathSync(packagedApp), 'Contents/Resources/runtime/node'));
}
const routes = packagedApp
  ? pathToFileURL(path.join(packagedApp, 'Contents/Resources/backend/ai/routes.mjs'))
  : new URL('../../backend/ai/routes.mjs', import.meta.url);
const { handle } = await import(routes);

const enabled = process.env.MC001_R7_LOCAL_OLLAMA === '1';
const BASE = process.env.R7_OLLAMA_BASE ?? 'http://127.0.0.1:11434/v1';
const MODEL = process.env.R7_OLLAMA_MODEL ?? 'qwen3:4b-instruct-2507-q4_K_M';

function fakeRes() {
  return Object.assign(new EventEmitter(), {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(body = '') { this.body += String(body); },
  });
}
function fakeReq() {
  const req = new EventEmitter();
  req.method = 'POST';
  return req;
}
function parse(res) { return JSON.parse(res.body); }

test('R7 actual local Ollama provider: consent plan -> confirm -> apply returns Chinese without external route', { skip: !enabled && 'set MC001_R7_LOCAL_OLLAMA=1 with local Ollama' }, async () => {
  process.env.MC001_OLLAMA_KEY = 'ollama-local-placeholder'; // loopback-only; no account/paid credential
  const config = { ai: { baseURL: BASE, apiKeyEnv: 'MC001_OLLAMA_KEY', model: MODEL, timeoutMs: 120000, maxChars: 4000, maxCalls: 4, maxTokens: 4000 } };
  const session = { actor: 'r83-local-test', sessionId: 'r83-local-session', instanceIds: null, scopes: ['operate'] };
  let parsedBody = null;
  let res = fakeRes();
  const plan = await handle({ req: fakeReq(), res, url: new URL('http://local/api/v1/ai/plan'), session, parts: ['api','v1','ai','plan'], services: {}, config, readJson: async () => ({ instanceId: 'r83-local-instance', text: 'Minecraft server is ready', targetLang: 'zh', provider: 'bing', confirmOutbound: true }) });
  assert.equal(plan, true);
  assert.equal(res.statusCode, 200);
  parsedBody = parse(res);
  assert.equal(typeof parsedBody.planId, 'string');
  assert.equal(typeof parsedBody.consentChallenge, 'string');

  res = fakeRes();
  await handle({ req: fakeReq(), res, url: new URL('http://local/api/v1/ai/confirm'), session, parts: ['api','v1','ai','confirm'], services: {}, config, readJson: async () => ({ planId: parsedBody.planId, challenge: parsedBody.consentChallenge }) });
  assert.equal(res.statusCode, 200);

  res = fakeRes();
  await handle({ req: fakeReq(), res, url: new URL('http://local/api/v1/ai/apply'), session, parts: ['api','v1','ai','apply'], services: {}, config, readJson: async () => ({ planId: parsedBody.planId }) });
  assert.equal(res.statusCode, 200, res.body);
  const applied = parse(res);
  assert.equal(applied.ok, true);
  assert.equal(applied.provider, 'bing');
  assert.match(applied.text, /Minecraft/);
  assert.notEqual(applied.text, 'Minecraft server is ready');
  assert.match(applied.text, /服务器|就绪|准备/);
  assert.doesNotMatch(applied.text, /⟦T\d+⟧/);
});
