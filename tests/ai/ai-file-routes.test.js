import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../../backend/ai/routes.mjs';

// Stub translator: contract test only, NOT a real translation call.
const sessions = {
  admin: { actor: 's-admin', sessionId: 'sess-admin', scopes: ['operate'], instanceIds: null },
  limited: { actor: 's-limited', sessionId: 'sess-limited', scopes: ['operate'], instanceIds: ['inst-a'] },
};
const stubProvider = { __testOnly: true, resolve: (r) => r, translate: async (spec) => spec.text.replace(/[\u4e00-\u9fff]/g, '译') };
const sha = (text) => createHash('sha256').update(text).digest('hex');

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'mc-file-'));
  const rootA = join(base, 'A'); const rootB = join(base, 'B'); mkdirSync(rootA); mkdirSync(rootB);
  const write = (root, obj) => writeFileSync(join(root, 'config.json'), JSON.stringify(obj, null, 2) + '\n');
  write(rootA, { motd: '欢迎 %s 来到服务器', 'max-players': 20 });
  write(rootB, { motd: '欢迎', 'max-players': 10 });
  return { base, rootA, rootB, overlayDir: join(base, 'overlay') };
}
function start(f) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const session = sessions[req.headers['x-test-actor']];
    const claimed = await handle({
      req, res, url, session, parts: url.pathname.split('/').slice(1),
      services: { translator: stubProvider, instanceService: { rootFor: (id) => ({ 'inst-a': f.rootA, 'inst-b': f.rootB })[id] } },
      config: { ai: { overlayDir: f.overlayDir, timeoutMs: 5000 } },
    });
    if (!claimed) res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  })));
}
const post = (base, path, actor, body) => fetch(base + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-test-actor': actor },
  body: JSON.stringify(body),
});

test('overlay HTTP: server reads real file, GET invalidates after file change', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
    const created = await post(srv.base, '/api/v1/ai/overlay', 'admin', { instanceId: 'inst-a', relPath: 'config.json', keyPath: 'motd', translated: '译好', original: 'fake', fileHash: 'a'.repeat(64) });
    assert.equal(created.status, 200);
    const record = await created.json();
    assert.equal(record.original, '欢迎 %s 来到服务器', 'server value wins over client input');
    assert.equal(record.fileHash, sha(before), 'server hash wins over client hash');
    assert.equal(record.fileHash === 'a'.repeat(64), false);
    const listed = await (await fetch(`${srv.base}/api/v1/ai/overlay?instanceId=inst-a`, { headers: { 'x-test-actor': 'admin' } })).json();
    assert.equal(listed.items.length, 1);
    writeFileSync(join(f.rootA, 'config.json'), JSON.stringify({ motd: '欢迎 %s 来到服务器', 'max-players': 21 }, null, 2) + '\n');
    const after = await (await fetch(`${srv.base}/api/v1/ai/overlay?instanceId=inst-a`, { headers: { 'x-test-actor': 'admin' } })).json();
    assert.equal(after.items.length, 0, 'invalidated by current file hash');
  } finally { await srv.close(); }
});

test('missing runtime instanceService is refused even if config would carry roots', async () => {
  const f = fixture();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const claimed = await handle({
      req, res, url, session: sessions.admin, parts: url.pathname.split('/').slice(1),
      services: { translator: stubProvider },
      config: { ai: { instanceRoots: { 'inst-a': f.rootA }, overlayDir: f.overlayDir } },
    });
    if (!claimed) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await post(base, '/api/v1/ai/overlay', 'admin', { instanceId: 'inst-a', relPath: 'config.json', keyPath: 'motd', translated: 'x' });
    assert.equal(response.status, 503);
  } finally { await new Promise((r) => server.close(r)); }
});

test('overlay HTTP: ACL and path escape are rejected', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const denied = await post(srv.base, '/api/v1/ai/overlay', 'limited', { instanceId: 'inst-b', relPath: 'config.json', keyPath: 'motd', translated: 'x' });
    assert.equal(denied.status, 403);
    const escape = await post(srv.base, '/api/v1/ai/overlay', 'admin', { instanceId: 'inst-a', relPath: '../B/config.json', keyPath: 'motd', translated: 'x' });
    assert.equal(escape.status, 400);
  } finally { await srv.close(); }
});

test('plan-file/apply-file E2E writes only A, includes immutable plan and confirm gate', async () => {
  const f = fixture(); const srv = await start(f);
  try {
    const bBefore = sha(readFileSync(join(f.rootB, 'config.json'), 'utf8'));
    const noConsent = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh' });
    assert.equal(noConsent.status, 428);
    const denied = await post(srv.base, '/api/v1/ai/plan-file', 'limited', { instanceId: 'inst-b', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    assert.equal(denied.status, 403);
    const planned = await post(srv.base, '/api/v1/ai/plan-file', 'admin', { instanceId: 'inst-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    assert.equal(planned.status, 200);
    const plan = await planned.json();
    assert.ok(plan.planId && plan.segments.length >= 1);
    assert.ok(plan.segments.some((seg) => seg.original.includes('欢迎')));
    const noConfirm = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId });
    assert.equal(noConfirm.status, 428);
    const applied = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(applied.status, 200);
    const body = await applied.json();
    assert.equal(body.applied, true);
    const a = JSON.parse(readFileSync(join(f.rootA, 'config.json'), 'utf8'));
    assert.equal(a['max-players'], 20);
    assert.ok(a.motd.includes('%s'), 'placeholder preserved');
    assert.ok(a.motd.startsWith('译'), 'prose translated by stub');
    assert.equal(sha(readFileSync(join(f.rootB, 'config.json'), 'utf8')), bBefore, 'B unchanged');
    const replay = await post(srv.base, '/api/v1/ai/apply-file', 'admin', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(replay.status, 404, 'plan consumed');
  } finally { await srv.close(); }
});
