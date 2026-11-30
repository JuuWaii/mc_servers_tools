// Round25 R7: real backend/server/main.js child + isolated loopback
// OpenAI-compatible mock. No real provider, cloud, paid request, or external network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { createDshBridgeHandler } from '../../dsh-bundle/bridge-handler.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const TEST_KEY = `test-${randomBytes(16).toString('hex')}`;
const KEY_ENV = 'MC001_TEST_R7_KEY';
const TOKEN = randomBytes(32).toString('hex');

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
function baseEnv(dir) {
  return { ...process.env, MC001_DATA_DIR: dir, MC001_TOKEN: TOKEN, MC001_PORT: '0', MC001_REMOTE: '0', MC001_BACKUPS_ENABLED: '0' };
}
function spawnMain(env) {
  const child = spawn(process.execPath, ['server/main.js'], { cwd: path.join(REPO, 'backend'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return { child, logs: () => ({ stdout, stderr }) };
}
function waitDaemon(dir, timeoutMs = 15000) {
  const file = path.join(dir, 'daemon.json');
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try { const json = JSON.parse(fs.readFileSync(file, 'utf8')); if (json.port) return resolve(json); } catch { /* wait */ }
      if (Date.now() - start > timeoutMs) return reject(new Error('daemon.json timeout'));
      setTimeout(tick, 100);
    };
    tick();
  });
}
function waitExit(child, timeoutMs = 10000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) { resolve(child.exitCode); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(null); }, timeoutMs);
    timer.unref?.();
    child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}
async function stopMain(entry) {
  if (entry.child.exitCode === null) { try { entry.child.kill('SIGTERM'); } catch { /* ignore */ } await waitExit(entry.child); }
}
async function post(base, pathname, body, token) {
  const response = await fetch(base + pathname, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null; try { json = await response.json(); } catch { /* empty */ }
  return { status: response.status, json };
}
function startMock() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw);
    calls.push({ url: req.url, host: req.headers.host, authorization: req.headers.authorization ?? null, model: body.model, rawBody: raw });
    const prompt = body.messages?.at(-1)?.content ?? '';
    const numbered = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
    const translations = numbered.map(({ text }) => `译:${text}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(translations) } }] }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, port: server.address().port })));
}
async function startConfiguredChild(dir, mock) {
  process.env[KEY_ENV] = TEST_KEY;
  const env = {
    ...baseEnv(dir),
    MC001_AI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`,
    MC001_AI_KEY_ENV: KEY_ENV,
    MC001_AI_MODEL: 'mock-model',
    MC001_AI_TIMEOUT_MS: '5000',
    MC001_REMOTE: '1',
  };
  const entry = spawnMain(env);
  const identity = await waitDaemon(dir);
  return { entry, base: `http://127.0.0.1:${identity.port}` };
}
function deleteKeyEnv() { delete process.env[KEY_ENV]; }
function allFiles(root, out = []) {
  for (const name of fs.readdirSync(root).slice(0, 200)) {
    const full = path.join(root, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) allFiles(full, out);
    else if (stat.isFile() && stat.size <= 1024 * 1024) out.push(full);
  }
  return out;
}

test('main child default-off: no AI config means provider not configured (no adapter)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r7-off-'));
  const entry = spawnMain(baseEnv(dir));
  try {
    const identity = await waitDaemon(dir);
    const base = `http://127.0.0.1:${identity.port}`;
    const created = await post(base, '/api/v1/instances', { name: 'R7 Off', mcVersion: '1.21.4', core: 'paper', port: null }, TOKEN);
    assert.equal(created.status, 201);
    const id = created.json.instance.id;
    const planned = await post(base, '/api/v1/ai/plan-file', { instanceId: id, relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true }, TOKEN);
    assert.equal(planned.status, 501);
    assert.equal(planned.json.error.code, 'AI_PROVIDER_NOT_CONFIGURED');
  } finally {
    await stopMain(entry);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main child configured loopback provider: file/text plan/confirm/apply, endpoint/auth/host, no secret persistence', async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r7-on-'));
  let entry;
  try {
    const started = await startConfiguredChild(dir, mock);
    entry = started.entry;
    const base = started.base;
    const created = await post(base, '/api/v1/instances', { name: 'R7 On', mcVersion: '1.21.4', core: 'paper', port: null }, TOKEN);
    assert.equal(created.status, 201);
    const id = created.json.instance.id;
    const otherCreated = await post(base, '/api/v1/instances', { name: 'R7 Other', mcVersion: '1.21.4', core: 'paper', port: null }, TOKEN);
    assert.equal(otherCreated.status, 201);
    const otherId = otherCreated.json.instance.id;
    // main's InstanceService root layout: <dataDir>/instances/<id>.
    const instanceRoot = path.join(dir, 'instances', id);
    assert.equal(fs.existsSync(instanceRoot), true);
    const beforeText = `${JSON.stringify({ motd: '欢迎 %s 来到服务器', nested: { keep: 'Exact', count: 7 } }, null, 2)}\n`;
    fs.writeFileSync(path.join(instanceRoot, 'config.json'), beforeText);
    const beforeHash = sha256(beforeText);

    // Real admin pairing + scoped session, then use that session for AI. No direct service bypass.
    const pairCode = await post(base, '/api/v1/auth/pair/code', { scopes: ['operate'], instanceIds: [id] }, TOKEN);
    assert.equal(pairCode.status, 201);
    const pairResponse = await fetch(base + '/api/v1/auth/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairCode.json.code, clientName: 'r7-main-child' }),
    });
    assert.equal(pairResponse.status, 200);
    const scopedToken = (await pairResponse.json()).session.token;
    assert.match(scopedToken, /^[0-9a-f]{64}$/);

    // No provider request before explicit outbound consent or ACL rejection.
    const noConsent = await post(base, '/api/v1/ai/plan-file', { instanceId: id, relPath: 'config.json', type: 'json', targetLang: 'zh' }, scopedToken);
    assert.equal(noConsent.status, 428);
    const aclDenied = await post(base, '/api/v1/ai/plan-file', { instanceId: otherId, relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true }, scopedToken);
    assert.equal(aclDenied.status, 403);
    const noConsentText = await post(base, '/api/v1/ai/plan', { instanceId: id, text: 'Hello', targetLang: 'zh', provider: 'bing' }, scopedToken);
    assert.equal(noConsentText.status, 428);
    assert.equal(mock.calls.length, 0, 'provider must receive no request before consent/ACL');

    const plannedFile = await post(base, '/api/v1/ai/plan-file', { instanceId: id, relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true }, scopedToken);
    assert.equal(plannedFile.status, 200);
    const filePlan = plannedFile.json;
    assert.equal(filePlan.baseHash, beforeHash);
    assert.equal(sha256(fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8')), beforeHash);
    const appliedFile = await post(base, '/api/v1/ai/apply-file', { planId: filePlan.planId, confirm: true, challenge: filePlan.consentChallenge }, scopedToken);
    assert.equal(appliedFile.status, 200);
    const afterText = fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8');
    assert.equal(appliedFile.json.beforeHash, beforeHash);
    assert.equal(appliedFile.json.afterHash, sha256(afterText));
    const parsed = JSON.parse(afterText);
    assert.equal(parsed.motd, '译:欢迎 %s 来到服务器');
    assert.equal(parsed.nested.keep, '译:Exact');
    assert.equal(parsed.nested.count, 7);

    const textPlan = await post(base, '/api/v1/ai/plan', { instanceId: id, text: 'Hello %s', targetLang: 'zh', provider: 'bing', confirmOutbound: true }, scopedToken);
    assert.equal(textPlan.status, 200);
    const tp = textPlan.json;
    assert.equal((await post(base, '/api/v1/ai/confirm', { planId: tp.planId, challenge: tp.consentChallenge }, scopedToken)).status, 200);
    const appliedText = await post(base, '/api/v1/ai/apply', { planId: tp.planId, challenge: tp.consentChallenge }, scopedToken);
    assert.equal(appliedText.status, 200);
    assert.equal(appliedText.json.text, '译:Hello %s');

    assert.ok(mock.calls.length >= 2);
    const endpoint = `http://127.0.0.1:${mock.port}/v1/chat/completions`;
    assert.ok(mock.calls.every((call) => call.url === '/v1/chat/completions'));
    assert.ok(mock.calls.every((call) => call.host === `127.0.0.1:${mock.port}`));
    assert.ok(mock.calls.every((call) => call.authorization === `Bearer ${TEST_KEY}`));
    assert.ok(mock.calls.every((call) => call.model === 'mock-model'));
    assert.ok(mock.calls.every((call) => !call.rawBody.includes(TEST_KEY)));
    assert.equal(endpoint.includes(TEST_KEY), false, 'no secret in endpoint URL');

    await stopMain(entry);
    entry = null;
    const leaked = allFiles(dir).filter((file) => {
      try { return fs.readFileSync(file, 'utf8').includes(TEST_KEY); } catch { return false; }
    });
    assert.deepEqual(leaked, [], 'fixture key must not be persisted');
  } finally {
    if (entry) await stopMain(entry);
    await new Promise((resolve) => mock.server.close(resolve));
    deleteKeyEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main child local provider E2E: real scoped plan/apply/rollback; alternate and revoked sessions cannot replay', { timeout: 60000 }, async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r7-rollback-'));
  let entry;
  try {
    const started = await startConfiguredChild(dir, mock);
    entry = started.entry;
    const base = started.base;
    const created = await post(base, '/api/v1/instances', { name: 'R7 Rollback A', mcVersion: '1.21.4', core: 'paper', port: null }, TOKEN);
    assert.equal(created.status, 201);
    const id = created.json.instance.id;
    const other = await post(base, '/api/v1/instances', { name: 'R7 Rollback B', mcVersion: '1.21.4', core: 'paper', port: null }, TOKEN);
    assert.equal(other.status, 201);
    const otherId = other.json.instance.id;
    const instanceRoot = path.join(dir, 'instances', id);
    const otherRoot = path.join(dir, 'instances', otherId);
    const original = `${JSON.stringify({ motd: '欢迎 %s', nested: { keep: 'Exact' } }, null, 2)}\n`;
    fs.writeFileSync(path.join(instanceRoot, 'config.json'), original);
    const otherOriginal = `${JSON.stringify({ motd: 'B unchanged' }, null, 2)}\n`;
    fs.writeFileSync(path.join(otherRoot, 'config.json'), otherOriginal);
    const beforeHash = sha256(original);

    const pair = async () => {
      const code = await post(base, '/api/v1/auth/pair/code', { scopes: ['operate'], instanceIds: [id] }, TOKEN);
      assert.equal(code.status, 201);
      const response = await fetch(base + '/api/v1/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: code.json.code, clientName: 'r7-rollback' }) });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text).session;
    };
    const ownerA = await pair();
    const alternate = await pair();
    const revoked = await pair();

    const planned = await post(base, '/api/v1/ai/plan-file', { instanceId: id, relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true }, ownerA.token);
    assert.equal(planned.status, 200);
    const plan = planned.json;
    const applied = await post(base, '/api/v1/ai/apply-file', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge }, ownerA.token);
    assert.equal(applied.status, 200);
    const runId = applied.json.runId;
    assert.equal(typeof runId, 'string');
    const translated = fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8');
    assert.notEqual(translated, original);
    const callsAfterApply = mock.calls.length;

    const alternateReplay = await post(base, '/api/v1/ai/rollback-file', { runId }, alternate.token);
    assert.equal(alternateReplay.status, 404);
    assert.equal(alternateReplay.json.error.code, 'UNKNOWN_RUN');
    assert.equal(fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8'), translated, 'alternate session did not consume/alter');
    assert.equal(mock.calls.length, callsAfterApply, 'rollback made no provider call');

    const ownerRollback = await post(base, '/api/v1/ai/rollback-file', { runId }, ownerA.token);
    assert.equal(ownerRollback.status, 200);
    assert.equal(ownerRollback.json.restoredHash, beforeHash);
    assert.equal(fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8'), original);
    assert.equal(fs.readFileSync(path.join(otherRoot, 'config.json'), 'utf8'), otherOriginal);
    assert.equal(mock.calls.length, callsAfterApply, 'rollback made no provider call');

    const plannedRevoked = await post(base, '/api/v1/ai/plan-file', { instanceId: id, relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true }, revoked.token);
    assert.equal(plannedRevoked.status, 200);
    const revokedPlan = plannedRevoked.json;
    const appliedRevoked = await post(base, '/api/v1/ai/apply-file', { planId: revokedPlan.planId, confirm: true, challenge: revokedPlan.consentChallenge }, revoked.token);
    assert.equal(appliedRevoked.status, 200);
    const revokedRunId = appliedRevoked.json.runId;
    const revokedFile = fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8');
    const revokeResponse = await post(base, '/api/v1/auth/revoke', { sessionId: revoked.sessionId }, TOKEN);
    assert.equal(revokeResponse.status, 200);
    assert.equal(revokeResponse.json.revoked, true);
    const revokedReplay = await post(base, '/api/v1/ai/rollback-file', { runId: revokedRunId }, revoked.token);
    assert.equal(revokedReplay.status, 401);
    assert.equal(fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8'), revokedFile, 'revoked session cannot rollback');
    const adminReplay = await post(base, '/api/v1/ai/rollback-file', { runId: revokedRunId }, TOKEN);
    assert.equal(adminReplay.status, 404);
    assert.equal(fs.readFileSync(path.join(instanceRoot, 'config.json'), 'utf8'), revokedFile);
  } finally {
    if (entry) await stopMain(entry);
    await new Promise((resolve) => mock.server.close(resolve));
    deleteKeyEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main child sends consented, masked text and file segments through the DSH bridge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r7-dsh-'));
  const calls = [];
  const server = http.createServer();
  const bridgeToken = randomBytes(32).toString('hex');
  let entry;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const host = `127.0.0.1:${server.address().port}`;
    const bridge = createDshBridgeHandler({
      allowedHosts: [host],
      getToken: async () => bridgeToken,
      transport: { async translate(text, spec) {
        calls.push({ text, provider: spec.provider });
        return { text: `译:${text}` };
      } },
    });
    server.on('request', (req, res) => {
      assert.equal(req.url, '/mc-tools/ai/dsh-bridge');
      void bridge(req, res);
    });
    entry = spawnMain({
      ...baseEnv(dir),
      MC001_AI_DSH_ORIGIN: `http://${host}`,
      MC001_AI_DSH_TOKEN_ENV: 'MC001_TEST_DSH_KEY',
      MC001_TEST_DSH_KEY: bridgeToken,
    });
    const base = `http://127.0.0.1:${(await waitDaemon(dir)).port}`;
    const created = await post(base, '/api/v1/instances', { name: 'R7 bridge', mcVersion: '1.21.4', core: 'paper' }, TOKEN);
    assert.equal(created.status, 201);
    const instanceId = created.json.instance.id;
    const configPath = path.join(dir, 'instances', instanceId, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ message: 'File %s', count: 7 }));
    const request = { instanceId, targetLang: 'zh', provider: 'google' };
    const file = { ...request, relPath: 'config.json', type: 'json' };
    assert.equal((await post(base, '/api/v1/ai/plan-file', file, TOKEN)).status, 428);
    const text = await post(base, '/api/v1/ai/plan', {
      ...request, text: 'Hello %s', confirmOutbound: true,
    }, TOKEN);
    assert.equal(text.status, 200);
    assert.equal(calls.length, 0);
    const plan = { planId: text.json.planId, challenge: text.json.consentChallenge };
    assert.equal((await post(base, '/api/v1/ai/confirm', plan, TOKEN)).status, 200);
    const applied = await post(base, '/api/v1/ai/apply', plan, TOKEN);
    assert.equal(applied.status, 200);
    assert.equal(applied.json.text, '译:Hello %s');
    const filePlan = await post(base, '/api/v1/ai/plan-file', { ...file, confirmOutbound: true }, TOKEN);
    assert.equal(filePlan.status, 200);
    const cached = await post(base, '/api/v1/ai/plan-file', { ...file, confirmOutbound: true }, TOKEN);
    assert.equal(cached.status, 200);
    assert.equal(cached.json.segments.every(segment => segment.cached), true);
    assert.equal(calls.length, 2);
    const other = await post(base, '/api/v1/instances', { name: 'R7 bridge alternate', mcVersion: '1.21.4', core: 'paper', port: null }, TOKEN);
    assert.equal(other.status, 201);
    const otherId = other.json.instance.id;
    fs.copyFileSync(configPath, path.join(dir, 'instances', otherId, 'config.json'));
    const uncached = await post(base, '/api/v1/ai/plan-file', { ...file, instanceId: otherId, confirmOutbound: true }, TOKEN);
    assert.equal(uncached.status, 200);
    assert.equal(uncached.json.segments[0].cached, false);
    assert.equal(calls.length, 3);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).message, 'File %s');
    const fileApply = await post(base, '/api/v1/ai/apply-file', {
      planId: filePlan.json.planId, confirm: true, challenge: filePlan.json.consentChallenge,
    }, TOKEN);
    assert.equal(fileApply.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { message: '译:File %s', count: 7 });
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`message${i}`, `Distinct text ${i}`]));
    fs.writeFileSync(configPath, JSON.stringify(many));
    const limited = await post(base, '/api/v1/ai/plan-file', { ...file, confirmOutbound: true }, TOKEN);
    assert.equal(limited.status, 413);
    assert.equal(limited.json.error.code, 'BUDGET_EXCEEDED');
    assert.equal(calls.length, 13);
    assert.ok(calls.every(call => call.provider === 'google' && !call.text.includes('%s')));
    assert.ok(!JSON.stringify(entry.logs()).includes(bridgeToken));
  } finally {
    if (entry) await stopMain(entry);
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
