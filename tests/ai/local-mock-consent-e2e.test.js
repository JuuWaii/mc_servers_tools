// R7 product consent pipeline through the real createApp AI routes, using a
// loopback OpenAI-compatible mock with a non-secret fixture key. No external calls,
// no user credentials, no paid/cloud provider. File proof uses exact bytes/hashes.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../../backend/core/config.js';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { createApp } from '../../backend/server/app.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { SessionStore } from '../../backend/auth/sessions.js';
import { diagnoseProviderReadiness, LOCAL_TEST_PROVENANCE } from './provider-readiness.mjs';

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const TEST_KEY = 'test-local-ai-nonsecret-fixture-key';
const KEY_ENV = 'MC001_TEST_AI_KEY';

function startMock() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push({ authorization: req.headers.authorization ?? null, model: body.model, rawBody: JSON.stringify(body) });
    const prompt = body.messages?.at(-1)?.content ?? '';
    const line = prompt.slice(prompt.lastIndexOf('\n') + 1);
    const numbered = JSON.parse(line);
    const translations = numbered.map(({ text }) => `译:${text}`); // preserves sentinels
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(translations) } }] }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, port: server.address().port })));
}

test('product file/text translate plan/confirm/apply via local OpenAI-compatible mock', async (t) => {
  const mock = await startMock();
  process.env[KEY_ENV] = TEST_KEY;
  const dataDir = mkdtempSync(join(tmpdir(), 'mc-ai-consent-'));
  let db;
  let app;
  try {
    const config = loadConfig({
      MC001_DATA_DIR: dataDir, MC001_TOKEN: 'e7'.repeat(32), MC001_PORT: '0', MC001_REMOTE: '1',
      MC001_AI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`, MC001_AI_KEY_ENV: KEY_ENV,
      MC001_AI_MODEL: 'mock-model', MC001_AI_TIMEOUT_MS: '5000',
    });
    const readiness = diagnoseProviderReadiness({ config, env: process.env, confirmOutbound: true, provenance: LOCAL_TEST_PROVENANCE });
    assert.equal(readiness.ready, true);
    assert.equal(readiness.testOnly, true);
    assert.equal(readiness.baseURL, `http://127.0.0.1:${mock.port}/v1`);
    assert.equal(JSON.stringify(readiness).includes(TEST_KEY), false);

    db = openDatabase(config.dbFile, new URL('../../backend/db/migrations/', import.meta.url).pathname);
    const bus = new EventBus({ bufferSize: 128 });
    const instances = new InstanceRepository(db);
    const audit = new AuditRepository(db);
    const instanceService = new InstanceService({ instances, audit, bus, dataDir, bindings: null });
    const tokenStore = new SessionStore({ db, staticToken: config.token });
    app = createApp({ config, bus, services: { instances, audit, instanceService }, tokenStore, logger: { error() {} } });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const admin = { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' };
    const post = async (pathname, body, auth = admin) => {
      const response = await fetch(base + pathname, { method: 'POST', headers: auth, body: JSON.stringify(body) });
      let json = null; try { json = await response.json(); } catch { /* empty */ }
      return { status: response.status, json };
    };

    const created = await post('/api/v1/instances', { name: 'AI E2E', mcVersion: '1.21.4', core: 'paper', port: null });
    assert.equal(created.status, 201);
    const instanceId = created.json.instance.id;
    const root = instanceService.rootFor(instanceId);
    const beforeText = `${JSON.stringify({ motd: '欢迎 %s 来到服务器', nested: { keep: 'Exact', count: 7 }, 'max-players': 20 }, null, 2)}\n`;
    writeFileSync(join(root, 'config.json'), beforeText);
    const beforeHash = sha256(beforeText);

    const code = await post('/api/v1/auth/pair/code', { scopes: ['operate'], instanceIds: [instanceId] });
    assert.equal(code.status, 201);
    const paired = await fetch(base + '/api/v1/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: code.json.code, clientName: 'ai-consent-e2e' }) });
    assert.equal(paired.status, 200);
    const pairedJson = await paired.json();
    const aiToken = pairedJson.session.token;
    assert.match(aiToken, /^[0-9a-f]{64}$/);
    const aiAuth = { authorization: `Bearer ${aiToken}`, 'content-type': 'application/json' };

    // File plan requires explicit outbound consent and performs no disk mutation.
    const noConsent = await post('/api/v1/ai/plan-file', { instanceId, relPath: 'config.json', type: 'json', targetLang: 'zh' }, aiAuth);
    assert.equal(noConsent.status, 428);
    assert.equal(sha256(readFileSync(join(root, 'config.json'), 'utf8')), beforeHash);

    const planned = await post('/api/v1/ai/plan-file', { instanceId, relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true }, aiAuth);
    assert.equal(planned.status, 200);
    const plan = planned.json;
    assert.equal(plan.baseHash, beforeHash);
    assert.ok(plan.segments.some((segment) => segment.original === '欢迎 %s 来到服务器'));
    assert.equal(sha256(readFileSync(join(root, 'config.json'), 'utf8')), beforeHash, 'planning must not write');

    // Cancel/non-consent/wrong challenge never mutate the exact bytes.
    const noApply = await post('/api/v1/ai/apply-file', { planId: plan.planId }, aiAuth);
    assert.equal(noApply.status, 428);
    assert.equal(sha256(readFileSync(join(root, 'config.json'), 'utf8')), beforeHash);
    const wrong = await post('/api/v1/ai/apply-file', { planId: plan.planId, confirm: true, challenge: '00'.repeat(16) }, aiAuth);
    assert.equal(wrong.status, 403);
    assert.equal(sha256(readFileSync(join(root, 'config.json'), 'utf8')), beforeHash);

    const applied = await post('/api/v1/ai/apply-file', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge }, aiAuth);
    assert.equal(applied.status, 200);
    const afterText = readFileSync(join(root, 'config.json'), 'utf8');
    const afterHash = sha256(afterText);
    assert.equal(applied.json.beforeHash, beforeHash);
    assert.equal(applied.json.afterHash, afterHash);
    assert.equal(plan.afterHash, afterHash);
    const after = JSON.parse(afterText);
    assert.equal(after['max-players'], 20);
    assert.equal(after.nested.keep, '译:Exact');
    assert.equal(after.nested.count, 7);
    assert.equal(after.motd, '译:欢迎 %s 来到服务器');
    assert.equal((await post('/api/v1/ai/apply-file', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge }, aiAuth)).status, 404);

    // Text product path: plan → explicit confirm challenge → apply; no file mutation.
    const textPlan = await post('/api/v1/ai/plan', { instanceId, text: 'Hello %s', targetLang: 'zh', provider: 'bing', confirmOutbound: true }, aiAuth);
    assert.equal(textPlan.status, 200);
    const tp = textPlan.json;
    assert.ok(tp.consentChallenge);
    assert.equal((await post('/api/v1/ai/apply', { planId: tp.planId }, aiAuth)).status, 412);
    assert.equal((await post('/api/v1/ai/confirm', { planId: tp.planId, challenge: '00'.repeat(16) }, aiAuth)).status, 403);
    assert.equal((await post('/api/v1/ai/confirm', { planId: tp.planId, challenge: tp.consentChallenge }, aiAuth)).status, 200);
    const textApply = await post('/api/v1/ai/apply', { planId: tp.planId, challenge: tp.consentChallenge }, aiAuth);
    assert.equal(textApply.status, 200);
    assert.equal(textApply.json.text, '译:Hello %s');
    assert.equal(sha256(readFileSync(join(root, 'config.json'), 'utf8')), afterHash, 'text apply must not mutate file');

    // Local mock only; fixture key appears only in the Authorization header, never in bodies.
    assert.ok(mock.calls.length >= 2);
    assert.ok(mock.calls.every((call) => call.authorization === `Bearer ${TEST_KEY}`));
    assert.ok(mock.calls.every((call) => call.model === 'mock-model'));
    assert.ok(mock.calls.every((call) => call.rawBody.includes(TEST_KEY) === false), 'fixture key must not leak into request body');
  } finally {
    delete process.env[KEY_ENV];
    if (app) await new Promise((resolve) => app.server.close(resolve));
    try { db?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => mock.server.close(resolve));
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
