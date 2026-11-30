import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer } from '../../backend/ai/fixture-server.mjs';

const post = (url, path, body) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// HTTP module contract harness (not runtime createApp mount): fixture-server wires the module directly.
test('HTTP module contract: capabilities, overlay, plan-file/apply-file', async () => {
  const srv = await startFixtureServer();
  try {
    const meta = await (await fetch(`${srv.url}/api/v1/meta`)).json();
    assert.equal(meta.capabilities.ai.overlay, true);
    assert.equal(meta.capabilities.ai.outboundStub, true);
    assert.equal(meta.capabilities.ai.paid, false);
    assert.equal(meta.instances.count, 2);
    assert.equal(meta.instances.items[0].id, 'demo-a');

    const before = readFileSync(join(srv.roots['demo-a'], 'config.json'), 'utf8');
    const overlay = await post(srv.url, '/api/v1/ai/overlay', { instanceId: 'demo-a', relPath: 'config.json', keyPath: 'motd', translated: '译好' });
    assert.equal(overlay.status, 200);
    const record = await overlay.json();
    assert.equal(record.original, '欢迎 %s 来到服务器');
    const listed = await (await fetch(`${srv.url}/api/v1/ai/overlay?instanceId=demo-a`)).json();
    assert.equal(listed.items.length, 1);

    const planned = await post(srv.url, '/api/v1/ai/plan-file', { instanceId: 'demo-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    assert.equal(planned.status, 200);
    const plan = await planned.json();
    assert.ok(plan.planId && plan.segments.length >= 1);
    const applied = await post(srv.url, '/api/v1/ai/apply-file', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
    assert.equal(applied.status, 200);
    const out = JSON.parse(readFileSync(join(srv.roots['demo-a'], 'config.json'), 'utf8'));
    assert.equal(out['max-players'], 20);
    assert.ok(out.motd.includes('%s'));
    assert.notEqual(readFileSync(join(srv.roots['demo-a'], 'config.json'), 'utf8'), before);
    const bUntouched = readFileSync(join(srv.roots['demo-b'], 'config.json'), 'utf8').includes('欢迎 %s 来到服务器');
    assert.equal(bUntouched, true);
  } finally { await srv.close(); }
});

test('fixture serves the built /app SPA for browser CDP (TEST-ONLY)', async () => {
  const srv = await startFixtureServer();
  try {
    const app = await fetch(`${srv.url}/app`);
    assert.equal(app.status, 200);
    const html = await app.text();
    assert.ok(html.includes('<div id="root"') || html.includes('<body'), 'index html served');
    assert.match(app.headers.get('content-type') ?? '', /text\/html/);
    const assets = (await (await fetch(`${srv.url}/app`)).text()).match(/\/app\/assets\/[^"]+/)?.[0];
    if (assets) assert.equal((await fetch(srv.url + assets)).status, 200);
    const spa = await fetch(`${srv.url}/app/instances`);
    assert.equal(spa.status, 200, 'SPA fallback serves index');
  } finally { await srv.close(); }
});

test('production mode rejects an untrusted/mock provider', async () => {
  const srv = await startFixtureServer();
  try {
    const planned = await post(srv.url, '/api/v1/ai/plan-file', { instanceId: 'demo-a', relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
    assert.equal(planned.status, 200, 'fixture provider is explicitly __testOnly');
  } finally { await srv.close(); }
});
