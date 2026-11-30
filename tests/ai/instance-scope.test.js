import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  planFile, applyPlan, createPlanStore, hashInstanceFiles, pathInsideRoot,
} from '../../backend/ai/src/pipeline.js';
import { createCache } from '../../backend/ai/src/cache.js';

const translateCJK = (text) => text.replace(/[\u4e00-\u9fff]/g, '译');

function makeInstance(name, config) {
  const root = mkdtempSync(join(tmpdir(), `mc-ai-${name}-`));
  writeFileSync(join(root, 'config.json'), JSON.stringify(config, null, 2) + '\n');
  return root;
}

const apply = async (plan, root, authorize) => {
  const store = createPlanStore();
  const planId = store.put(plan);
  store.confirm(planId);
  return applyPlan({ planId, store, resolveRoot: () => root, authorize });
};

const authorizeFor = (root) => {
  const real = realpathSync(root);
  return ({ instanceId, action, path }) => {
  if (instanceId !== 'A') return false;
  try {
    pathInsideRoot(real, path);
    return true;
  } catch {
    return false;
  }
  };
};

test('plan applies only to the target instance; the other instance hash is unchanged', async () => {
  const rootA = makeInstance('A', { name: '生存服', motd: '欢迎 %s 来到服务器', 'max-players': 20 });
  const rootB = makeInstance('B', { name: '创造服', motd: '欢迎 %s', 'max-players': 10 });
  const beforeB = hashInstanceFiles(rootB, ['config.json']);

  const plan = await planFile({
    instanceId: 'A', relPath: 'config.json', type: 'json',
    content: readFileSync(join(rootA, 'config.json'), 'utf8'),
    targetLang: 'zh', translator: translateCJK,
  });
  const applied = await apply(plan, rootA, authorizeFor(rootA));

  const a = JSON.parse(readFileSync(join(rootA, 'config.json'), 'utf8'));
  assert.equal(a['max-players'], 20);
  assert.ok(a.motd.startsWith('译'), a.motd);
  assert.ok(a.motd.includes('%s'), 'placeholder survives');
  assert.equal(hashInstanceFiles(rootB, ['config.json'])['config.json'], beforeB['config.json']);
  assert.equal(applied.beforeHash, plan.baseHash);
  assert.notEqual(applied.afterHash, plan.baseHash);
});

test('rollback restores the original bytes', async () => {
  const root = makeInstance('A', { motd: '你好世界' });
  const content = readFileSync(join(root, 'config.json'), 'utf8');
  const plan = await planFile({ instanceId: 'A', relPath: 'config.json', type: 'json', content, targetLang: 'zh', translator: translateCJK });
  const applied = await apply(plan, root, authorizeFor(root));
  assert.notEqual(readFileSync(join(root, 'config.json'), 'utf8'), content);
  const rolled = await applied.rollback();
  assert.equal(rolled.restoredHash, plan.baseHash);
  assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), content);
});

test('instanceId is mandatory and authorization failure denies the write', async () => {
  const root = makeInstance('A', { motd: '你好' });
  const content = readFileSync(join(root, 'config.json'), 'utf8');
  await assert.rejects(
    () => planFile({ instanceId: '', relPath: 'config.json', type: 'json', content, targetLang: 'zh', translator: translateCJK }),
    (e) => e.code === 'INSTANCE_REQUIRED',
  );
  const plan = await planFile({ instanceId: 'A', relPath: 'config.json', type: 'json', content, targetLang: 'zh', translator: translateCJK });
  const seen = [];
  await assert.rejects(() => apply(plan, root, async (request) => { seen.push(request); return false; }), (e) => e.code === 'FORBIDDEN');
  assert.equal(seen[0].instanceId, 'A');
  assert.equal(seen[0].action, 'ai.write');
  assert.ok(seen[0].path.endsWith('config.json'));
});

test('path escape and traversal are rejected before writing', async () => {
  const rootA = makeInstance('A', { motd: '你好' });
  const rootB = makeInstance('B', { motd: '你好' });
  const content = readFileSync(join(rootA, 'config.json'), 'utf8');
  await assert.rejects(
    () => planFile({ instanceId: 'A', relPath: '../B/config.json', type: 'json', content, targetLang: 'zh', translator: translateCJK }),
    (e) => e.code === 'INVALID_PATH',
  );
  const forged = {
    instanceId: 'A', relPath: '../B/config.json', type: 'json', baseHash: 'x', outputContent: '{}',
  };
  await assert.rejects(() => apply(forged, rootA, authorizeFor(rootA)), (e) => e.code === 'PATH_ESCAPE');
  assert.equal(readFileSync(join(rootB, 'config.json'), 'utf8'), JSON.stringify({ motd: '你好' }, null, 2) + '\n');
});

test('sensitive values are never sent; only clean prose is translated', async () => {
  const root = makeInstance('A', { token: 'sk-abcdefgh12345678', motd: '欢迎 %s' });
  const plan = await planFile({
    instanceId: 'A', relPath: 'config.json', type: 'json',
    content: readFileSync(join(root, 'config.json'), 'utf8'),
    targetLang: 'zh', translator: translateCJK,
  });
  assert.equal(plan.segments.length, 1);
  assert.ok(plan.segments[0].original.includes('欢迎'));
  assert.equal(plan.segments[0].sensitive, false);
  assert.ok(!JSON.stringify(plan.segments).includes('sk-'), 'secret never enters a translation segment');
  const out = JSON.parse(plan.outputContent);
  assert.equal(out.token, 'sk-abcdefgh12345678', 'secret kept byte-identical');
  assert.ok(out.motd.includes('%s'));
});

test('cache hits keyed by content+language+model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-ai-plan-cache-'));
  const cache = createCache(dir);
  const content = readFileSync(join(makeInstance('A', { motd: '你好世界' }), 'config.json'), 'utf8');
  const args = { instanceId: 'A', relPath: 'config.json', type: 'json', content, targetLang: 'zh', translator: translateCJK, cache };
  const first = await planFile(args);
  const second = await planFile(args);
  assert.equal(first.segments[0].cached, false);
  assert.equal(second.segments[0].cached, true);
  const otherModel = await planFile({ ...args, model: 'another-model' });
  assert.equal(otherModel.segments[0].cached, false);
});

test('a file changed after planning triggers a conflict, not an overwrite', async () => {
  const root = makeInstance('A', { motd: '你好世界' });
  const content = readFileSync(join(root, 'config.json'), 'utf8');
  const plan = await planFile({ instanceId: 'A', relPath: 'config.json', type: 'json', content, targetLang: 'zh', translator: translateCJK });
  writeFileSync(join(root, 'config.json'), JSON.stringify({ motd: '外部修改' }) + '\n');
  await assert.rejects(() => apply(plan, root, authorizeFor(root)), (e) => e.code === 'CONFLICT');
});

test('plan is immutable and carries schema/output hashes', async () => {
  const root = makeInstance('A', { motd: '你好世界', port: 25565 });
  const plan = await planFile({ instanceId: 'A', relPath: 'config.json', type: 'json', content: readFileSync(join(root, 'config.json'), 'utf8'), targetLang: 'zh', translator: translateCJK });
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(plan.outputHash, plan.afterHash);
  assert.match(plan.schemaSignature, /object\{/);
  assert.throws(() => { plan.outputContent = '{"x":1}'; }, TypeError);
});

test('unsupported file types fail loudly instead of claiming comment-preserving translation', async () => {
  await assert.rejects(
    () => planFile({ instanceId: 'A', relPath: 'config.xml', type: 'xml', content: '<motd>你好</motd>', targetLang: 'zh', translator: translateCJK }),
    (e) => e.code === 'UNSUPPORTED_FILE_TYPE',
  );
});

test('apply rejects a plan whose content no longer matches its hashes', async () => {
  const root = makeInstance('A', { motd: '你好世界' });
  const content = readFileSync(join(root, 'config.json'), 'utf8');
  const plan = await planFile({ instanceId: 'A', relPath: 'config.json', type: 'json', content, targetLang: 'zh', translator: translateCJK });
  const store = createPlanStore();
  const tampered = { ...plan, outputContent: '{"motd":"篡改"}\n' };
  const id = store.put(tampered);
  store.confirm(id);
  await assert.rejects(() => applyPlan({ planId: id, store, resolveRoot: () => root, authorize: authorizeFor(root) }), (e) => e.code === 'PLAN_TAMPERED');
});


test('QA A-1 regression: applyPlan never accepts a caller-supplied instanceRoot', async () => {
  const rootA = makeInstance('A', { motd: '你好' });
  const rootB = makeInstance('B', { motd: '你好' });
  const plan = await planFile({ instanceId: 'A', relPath: 'config.json', type: 'json', content: readFileSync(join(rootA, 'config.json'), 'utf8'), targetLang: 'zh', translator: translateCJK });
  const store = createPlanStore();
  const planId = store.put(plan);
  store.confirm(planId);
  await assert.rejects(() => applyPlan({ planId, store, instanceRoot: rootB, authorize: () => true }), (e) => e.code === 'INSTANCE_RESOLVER_REQUIRED');
  // The root is only ever obtained from the server resolver; no client-supplied root path is accepted.
  const applied = await applyPlan({ planId, store, resolveRoot: () => rootA, authorize: () => true });
  assert.equal(applied.instanceId, 'A');
  assert.equal(applied.root, realpathSync(rootA));
});
