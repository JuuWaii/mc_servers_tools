/**
 * 真实 runtime mount：用 backend/server/app.js 的 createApp + 真实 InstanceService/DB/audit，
 * 只把 translator 换成明确 __testOnly 的 provider（无外发）。不是自造 server/meta。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../backend/core/config.js';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, AuditRepository } from '../../backend/db/repositories.js';
import { EventBus } from '../../backend/server/events.js';
import { createApp } from '../../backend/server/app.js';
import { InstanceService } from '../../backend/runtime/instance-service.js';
import { InstanceLocks } from '../../backend/runtime/instance-locks.js';
import { SessionStore } from '../../backend/auth/sessions.js';

const dataDir = mkdtempSync(join(tmpdir(), 'mc-createapp-'));
const config = loadConfig({ MC001_DATA_DIR: dataDir, MC001_TOKEN: 'test-token-createapp-0123456789abcdef', MC001_PORT: '0', MC001_REMOTE: '1' });
const db = openDatabase(config.dbFile, fileURLToPath(new URL('../../backend/db/migrations/', import.meta.url)));
const bus = new EventBus({ bufferSize: 128 });
const instances = new InstanceRepository(db);
const audit = new AuditRepository(db);
const instanceService = new InstanceService({ instances, audit, bus, dataDir, bindings: null });
const instanceLocks = new InstanceLocks({ db });
const outbound = [];
const translator = {
  __testOnly: true,
  resolve: (r) => r,
  translate: async (spec) => {
    outbound.push(spec.text);
    if (spec.text.startsWith('Drop token')) return 'Broken translation';
    return spec.text.replace(/[\u4e00-\u9fff]/g, '译').replace('Welcome', '欢迎');
  },
};
const app = createApp({
  config, bus,
  services: { instances, audit, instanceService, instanceLocks, translator, shutdown: () => {} },
  tokenStore: new SessionStore({ db, staticToken: config.token }),
});

let base;
let aiToken = config.token;
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` }, body: JSON.stringify(body) });
const get = (p) => fetch(base + p, { headers: { authorization: `Bearer ${config.token}` } });
const aiPost = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aiToken}` }, body: JSON.stringify(body) });
const aiGet = (p) => fetch(base + p, { headers: { authorization: `Bearer ${aiToken}` } });
const sha = (text) => createHash('sha256').update(text).digest('hex');

test('real createApp mount: instance create → overlay/plan-file/apply-file via runtime routes', async (t) => {
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    await new Promise((r) => app.server.close(r));
    try { db.close(); } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  // Paired session (has stable sessionId); static token has none, AI routes require sessionId.
  const codeResponse = await post('/api/v1/auth/pair/code', { scopes: ['operate'], instanceIds: null });
  assert.equal(codeResponse.status, 201);
  const { code } = await codeResponse.json();
  const paired = await fetch(base + '/api/v1/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, clientName: 'ai-e2e' }) });
  assert.equal(paired.status, 200);
  const pairBody = await paired.json();
  aiToken = pairBody.session.token ?? pairBody.token;
  assert.ok(aiToken && pairBody.session?.sessionId, 'paired session has sessionId and token');

  const created = await post('/api/v1/instances', { name: 'E2E', mcVersion: '1.21.4', core: 'paper', port: null });
  assert.equal(created.status, 201);
  const inst = (await created.json()).instance;
  const root = instanceService.rootFor(inst.id);
  writeFileSync(join(root, 'config.json'), JSON.stringify({ motd: '欢迎 %s 来到服务器', 'max-players': 20 }, null, 2) + '\n');

  const ov = await aiPost('/api/v1/ai/overlay', { instanceId: inst.id, relPath: 'config.json', keyPath: 'motd', translated: '译好' });
  assert.equal(ov.status, 200);
  assert.equal((await ov.json()).original, '欢迎 %s 来到服务器');
  const list = await (await aiGet(`/api/v1/ai/overlay?instanceId=${inst.id}`)).json();
  assert.equal(list.items.length, 1);

  const planned = await aiPost('/api/v1/ai/plan-file', { instanceId: inst.id, relPath: 'config.json', type: 'json', targetLang: 'zh', confirmOutbound: true });
  assert.equal(planned.status, 200, JSON.stringify(await planned.clone().json?.().catch?.(() => null)));
  const plan = await planned.json();
  assert.ok(plan.consentChallenge, 'plan returns one-time consent challenge');
  const applied = await aiPost('/api/v1/ai/apply-file', { planId: plan.planId, confirm: true, challenge: plan.consentChallenge });
  assert.equal(applied.status, 200);
  const out = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
  assert.equal(out['max-players'], 20);
  assert.ok(out.motd.includes('%s'));
  assert.ok(out.motd.startsWith('译'));
  // real meta is owned by runtime; assert only the contract we rely on
  const meta = await (await get('/api/v1/meta')).json();
  assert.equal(meta.capabilities.ai.overlay, true);
  assert.equal(meta.capabilities.ai.paid, false);
  assert.equal(typeof meta.capabilities.ai.planFile, 'boolean');

  const planFile = (type, relPath, confirmOutbound = true) => aiPost('/api/v1/ai/plan-file', {
    instanceId: inst.id, relPath, type, targetLang: 'zh', confirmOutbound,
  });
  const applyFile = (plan, overrides = {}) => aiPost('/api/v1/ai/apply-file', {
    planId: plan.planId, confirm: true, challenge: plan.consentChallenge, ...overrides,
  });
  const rollbackFile = (runId) => aiPost('/api/v1/ai/rollback-file', { runId });

  await t.test('Java properties changes only the MOTD, preserving escapes, newline bytes and lease-retry credentials', async () => {
    const relPath = 'server.properties';
    const file = join(root, relPath);
    const before = '# keep synthetic comment\r\n  m\\u006ftd \t:  Welcome \\%s \\u00A7a{player}\\t\\=\\!\r\n'
      + 'motd.other=Keep this \\\n   continuation\r\n'
      + 'rcon.pass\\u0077ord=SYNTHETIC-CREDENTIAL\nonline-mode=true\rmax-players=003\r\nlevel-name=fixture-world';
    const after = before.replace('Welcome', '\\u6b22\\u8fce');
    writeFileSync(file, before);
    assert.equal((await planFile('properties', relPath, false)).status, 428);
    const calls = outbound.length;
    const response = await planFile('properties', relPath);
    assert.equal(response.status, 200, await response.clone().text());
    const planned = await response.json();
    assert.deepEqual(planned.segments.map(({ keyPath, original, translated }) => ({ keyPath, original, translated })), [{
      keyPath: 'motd', original: 'Welcome %s §a{player}\t=!', translated: '欢迎 %s §a{player}\t=!',
    }]);
    assert.match(outbound[calls], /^Welcome ⟦T0⟧ ⟦T1⟧/);
    assert.equal(outbound.length, calls + 1);
    assert.equal(planned.baseHash, sha(before));
    assert.equal(planned.afterHash, sha(after));
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal((await applyFile(planned, { confirm: false })).status, 428);
    assert.equal((await applyFile(planned, { challenge: 'wrong' })).status, 403);

    await instanceLocks.withLock(inst.id, { purpose: 'config-write', operationId: 'fixture:config' }, async () => {
      const busy = await applyFile(planned);
      assert.equal(busy.status, 409);
      assert.equal((await busy.json()).error.code, 'INSTANCE_BUSY');
      assert.equal(readFileSync(file, 'utf8'), before);
    });
    const appliedResponse = await applyFile(planned);
    assert.equal(appliedResponse.status, 200, await appliedResponse.clone().text());
    const appliedFile = await appliedResponse.json();
    assert.equal(appliedFile.afterHash, sha(after));
    assert.equal(readFileSync(file, 'utf8'), after);
    assert.equal((await applyFile(planned)).status, 404);

    await instanceLocks.withLock(inst.id, { purpose: 'core-write', operationId: 'fixture:core' }, async () => {
      const busy = await rollbackFile(appliedFile.runId);
      assert.equal(busy.status, 409);
      assert.equal((await busy.json()).error.code, 'INSTANCE_BUSY');
      assert.equal(readFileSync(file, 'utf8'), after);
    });
    const undone = await rollbackFile(appliedFile.runId);
    assert.equal(undone.status, 200, await undone.clone().text());
    assert.equal((await undone.json()).restoredHash, sha(before));
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal((await rollbackFile(appliedFile.runId)).status, 404);
    assert.equal(instanceLocks.inspect(inst.id), null);
  });

  await t.test('YAML and TOML translate single-line display strings while retaining settings and format', async () => {
    mkdirSync(join(root, 'config'), { recursive: true });
    const cases = [
      {
        type: 'yaml', relPath: 'config/messages.yml',
        source: '# synthetic YAML\r\nmessages:\r\n  welcome: Welcome %s # inline\r\n  title: Contact sample@example.test\r\n  description: |\r\n    Keep this layout\r\n'
          + 'enabled: false\ncount: 5\npermissions:\n  message: Keep this policy text\nprivate-key: SYNTHETIC-CREDENTIAL',
        from: 'welcome: Welcome %s', to: 'welcome: "欢迎 %s"',
      },
      {
        type: 'toml', relPath: 'config/messages.toml',
        source: '# synthetic TOML\r\nenabled = false\r\ncount = 5\r\n[permissions]\r\nmessage = "Keep this policy text"\r\n[messages]\r\n'
          + 'welcome = \'Welcome %s\' # inline\r\ntitle = "Contact sample@example.test"\r\nprivate-key = "SYNTHETIC-CREDENTIAL"\r\ndescription = """\r\nKeep this layout"""',
        from: 'welcome = \'Welcome %s\'', to: 'welcome = "欢迎 %s"',
      },
    ];
    for (const { type, relPath, source, from, to } of cases) {
      const file = join(root, relPath);
      writeFileSync(file, source);
      const calls = outbound.length;
      const response = await planFile(type, relPath);
      assert.equal(response.status, 200, await response.clone().text());
      const planned = await response.json();
      assert.deepEqual(outbound.slice(calls), ['Welcome ⟦T0⟧']);
      assert.equal(planned.segments.length, 2);
      assert.deepEqual(planned.segments.find(({ keyPath }) => keyPath === 'messages.title'), {
        keyPath: 'messages.title', original: '***REDACTED***', translated: '***REDACTED***', sensitive: true,
      });
      assert.ok(!JSON.stringify(planned).includes('SYNTHETIC-CREDENTIAL'));
      assert.equal(readFileSync(file, 'utf8'), source);
      const appliedResponse = await applyFile(planned);
      assert.equal(appliedResponse.status, 200, await appliedResponse.clone().text());
      const appliedFile = await appliedResponse.json();
      assert.equal(readFileSync(file, 'utf8'), source.replace(from, to));
      assert.equal((await rollbackFile(appliedFile.runId)).status, 200);
      assert.equal(readFileSync(file, 'utf8'), source);
    }
  });

  await t.test('reserved files and aliases, malformed structure, and lost tokens are refused', async () => {
    const calls = outbound.length;
    const reserved = await planFile('text', 'eula.txt');
    assert.equal((await reserved.json()).error.code, 'UNSUPPORTED_PATH');
    assert.equal((await (await planFile('json', 'ops.json')).json()).error.code, 'UNSUPPORTED_PATH');
    const eula = join(root, 'eula.txt');
    const alias = join(root, 'config', 'fixture-alias.txt');
    rmSync(eula, { force: true });
    writeFileSync(alias, 'Welcome synthetic alias');
    symlinkSync(alias, eula);
    assert.equal((await (await planFile('text', 'config/fixture-alias.txt')).json()).error.code, 'UNSUPPORTED_PATH');
    unlinkSync(eula);

    const file = join(root, 'server.properties');
    writeFileSync(file, 'motd=Welcome \\u0flg\n');
    assert.equal((await (await planFile('properties', 'server.properties')).json()).error.code, 'INVALID_STRUCTURE');
    writeFileSync(file, 'motd=Welcome there\nm\\u006ftd=Another greeting\n');
    const duplicate = await (await planFile('properties', 'server.properties')).json();
    assert.equal(duplicate.changed, false);
    assert.deepEqual(duplicate.segments, []);
    const noChanges = await applyFile(duplicate);
    assert.equal((await noChanges.json()).error.code, 'NO_CHANGES');
    const yaml = join(root, 'config', 'aliases.yaml');
    writeFileSync(yaml, 'title: &title Welcome\nmessage: *title\n');
    assert.equal((await (await planFile('yaml', 'config/aliases.yaml')).json()).error.code, 'INVALID_STRUCTURE');
    assert.equal(outbound.length, calls);

    writeFileSync(file, 'motd=Drop token %s\nworld-container=fixture\n');
    const dropped = await planFile('properties', 'server.properties');
    assert.equal(dropped.status, 422);
    assert.equal((await dropped.json()).error.code, 'TOKEN_INTEGRITY');
    assert.equal(readFileSync(file, 'utf8'), 'motd=Drop token %s\nworld-container=fixture\n');
  });
});
