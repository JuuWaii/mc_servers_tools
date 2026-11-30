import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handle } from '../../backend/ai/routes.mjs';

// Stub provider mimics the DSH translator contract; this is a contract test, NOT a real DSH call.
const sessions = {
  admin: { actor: 's-admin', sessionId: 'sess-admin', instanceIds: null, scopes: ['operate'] },
  limited: { actor: 's-limited', sessionId: 'sess-limited', instanceIds: ['inst-a'], scopes: ['operate'] },
  other: { actor: 's-other', sessionId: 'sess-other', instanceIds: null, scopes: ['operate'] },
};
const auditCalls = [];
const stubProvider = {
  resolve(request) { return { ...request }; },
  async translate(spec) { return spec.text.replace(/[\u4e00-\u9fff]/g, '译'); },
};

function start() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const actor = req.headers['x-test-actor'];
    const session = req.headers['x-test-session'] ? { ...sessions[actor], sessionId: req.headers['x-test-session'] } : sessions[actor];
    const claimed = await handle({ req, res, url, session, services: { translator: stubProvider, audit: { append: (entry) => auditCalls.push(entry) } }, config: { ai: {} } });
    if (!claimed) { res.writeHead(404).end(); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) });
  }));
}
const post = (base, path, actor, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(actor ? { 'x-test-actor': actor } : {}) }, body: JSON.stringify(body) });

test('plan/confirm/apply lifecycle, ACL, paid gate and cross-actor denial', async () => {
  const server = await start();
  try {
    const src = '欢迎 %s 加入服务器';
    const noConsent = await post(server.base, '/api/v1/ai/plan', 'admin', { instanceId: 'inst-a', text: src, targetLang: 'zh' });
    assert.equal(noConsent.status, 428);

    const denied = await post(server.base, '/api/v1/ai/plan', 'limited', { instanceId: 'inst-b', text: src, targetLang: 'zh', confirmOutbound: true });
    assert.equal(denied.status, 403);

    const paidNoConfirm = await post(server.base, '/api/v1/ai/plan', 'admin', { instanceId: 'inst-a', text: src, targetLang: 'zh', confirmOutbound: true, provider: 'deepseek-account' });
    assert.equal(paidNoConfirm.status, 501);

    const created = await post(server.base, '/api/v1/ai/plan', 'admin', { instanceId: 'inst-a', text: src, targetLang: 'zh', confirmOutbound: true });
    assert.equal(created.status, 200);
    const createdBody = await created.json();
    const { planId } = createdBody;
    assert.equal(createdBody.preview.provider, 'bing');
    assert.equal(createdBody.preview.chars, src.length);
    assert.equal(typeof createdBody.preview.maskedPreview, 'string');
    assert.deepEqual(createdBody.preview.redactions, {});

    const early = await post(server.base, '/api/v1/ai/apply', 'admin', { planId });
    assert.equal(early.status, 412);

    const steal = await post(server.base, '/api/v1/ai/confirm', 'other', { planId });
    assert.equal(steal.status, 404);

    const confirmed = await post(server.base, '/api/v1/ai/confirm', 'admin', { planId, challenge: createdBody.consentChallenge });
    assert.equal(confirmed.status, 200);
    assert.ok(auditCalls.some((entry) => entry.action === 'ai.outbound.confirm' && entry.detail.planId === planId), 'confirm is audited');

    const applied = await post(server.base, '/api/v1/ai/apply', 'admin', { planId });
    assert.equal(applied.status, 200);
    const result = await applied.json();
    assert.ok(result.text.includes('%s'), 'token restored');
    assert.ok(result.text.includes('译'), 'prose translated');
    assert.equal(result.provider, 'bing');
  } finally { await server.close(); }
});

test('plan is bound to the exact session, not only actor', async () => {
  const server = await start();
  try {
    const src = '你好';
    const created = await post(server.base, '/api/v1/ai/plan', 'admin', { instanceId: 'inst-a', text: src, targetLang: 'zh', confirmOutbound: true });
    const { planId } = await created.json();
    const response = await fetch(server.base + '/api/v1/ai/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-actor': 'admin', 'x-test-session': 'other-session' },
      body: JSON.stringify({ planId }),
    });
    assert.equal(response.status, 404, 'same actor in another session cannot confirm');
  } finally { await server.close(); }
});

test('body too large is rejected before any plan', async () => {
  const server = await start();
  try {
    const response = await post(server.base, '/api/v1/ai/plan', 'admin', { instanceId: 'inst-a', text: 'x'.repeat(70000), targetLang: 'zh', confirmOutbound: true });
    assert.equal(response.status, 413);
  } finally { await server.close(); }
});

test('non-AI paths return unclaimed false', async () => {
  const server = await start();
  try {
    const response = await fetch(`${server.base}/api/v1/instances`);
    assert.equal(response.status, 404);
  } finally { await server.close(); }
});
