// R4 Round21 addendum：快照历史携带**创建时**的世界事实（来自不可变 snapshot meta.json），
// 不 join 当前世界、不由当前名称推导；legacy 缺失时 world:null 且保留 worldId。
// 覆盖 rename/reset 后历史不变、B 实例隔离、ACL/local projection（无绝对路径）、manifest/hash 不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootTestBackend, startApp, closeApp, httpJson, pollOperation } from './http-boot.mjs';
import { makeWorld } from '../lib/fixtures.mjs';

async function createSnapshot(base, token, instanceId, body = {}) {
  const before = await httpJson(base, token, 'GET', `/api/v1/instances/${instanceId}/backups`);
  const beforeIds = new Set(before.body.items.map((s) => s.id));
  const create = await httpJson(base, token, 'POST', `/api/v1/instances/${instanceId}/backups`, { kind: 'manual', clone: false, ...body });
  assert.equal(create.status, 202, JSON.stringify(create.body));
  const op = await pollOperation(base, token, create.body.operation.id);
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  const after = await httpJson(base, token, 'GET', `/api/v1/instances/${instanceId}/backups`);
  const fresh = after.body.items.filter((s) => !beforeIds.has(s.id));
  assert.equal(fresh.length, 1);
  return fresh[0];
}

test('R4 历史世界事实：snapshot meta 捕获、rename/reset 不漂移、legacy world:null、B 隔离与 ACL', async (t) => {
  const env = bootTestBackend('history-world-capture');
  t.after(() => closeApp(env));
  // 实例先建（便于 scoped token 引用 id），再启动 app
  const instA = env.instanceService.create({ name: 'History A', mcVersion: '1.21.4', core: 'paper' });
  const instB = env.instanceService.create({ name: 'History B', mcVersion: '1.20.6', core: 'vanilla' });
  const rootA = instA.isolation.rootDir;
  const rootB = instB.isolation.rootDir;
  for (const [inst, root, levelName] of [[instA, rootA, 'A历史世界'], [instB, rootB, 'B历史世界']]) {
    fs.writeFileSync(path.join(root, 'server.properties'), 'level-name=world\n');
    makeWorld(path.join(root, 'world'), { levelName, regionCount: 2, regionMiB: 1, dimRegionCount: 1, playerdataCount: 2 });
  }
  const adminToken = 'a'.repeat(32) + 'admin';
  const readerA = 'r'.repeat(32) + 'readerA';
  const { base, tokens } = await startApp(env, {
    sessions: [
      { token: adminToken, actor: 'admin', scopes: ['read', 'operate', 'admin'] },
      { token: readerA, actor: 'readerA', scopes: ['read'], instanceIds: [instA.id] },
    ],
  });
  const admin = tokens[0].token;

  const worldsA = await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/worlds`);
  const worldA = worldsA.body.items.find((w) => w.relPath === 'world');
  assert.ok(worldA);
  const snapA = await createSnapshot(base, admin, instA.id, { worldRelPath: 'world' });
  const snapB = await createSnapshot(base, admin, instB.id, { worldRelPath: 'world' });

  // 1) 创建时的世界事实：relPath/levelName/dataVersion/versionName + capture 标记；不含绝对路径
  const listA1 = await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups`);
  const itemA = listA1.body.items.find((s) => s.id === snapA.id);
  assert.ok(itemA.world, 'world capture must exist');
  assert.equal(itemA.world.id, itemA.worldId);
  assert.equal(itemA.world.relPath, 'world');
  assert.equal(itemA.world.levelName, 'A历史世界');
  assert.equal(itemA.world.dataVersion, 4189);
  assert.equal(itemA.world.versionName, '1.21.4');
  assert.equal(itemA.worldCapture, 'snapshot-meta');
  assert.equal(itemA.metadataSchema, 'mc001.snapshot.v1');
  assert.ok(!JSON.stringify(itemA).includes(env.root), 'history must not expose absolute temp path');

  // 2) rename：当前世界改名后，历史仍保留创建时 relPath/levelName；不 join 当前世界
  fs.renameSync(path.join(rootA, 'world'), path.join(rootA, 'world-renamed'));
  const afterRename = await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups/${snapA.id}`);
  assert.equal(afterRename.body.snapshot.world.relPath, 'world');
  assert.equal(afterRename.body.snapshot.world.levelName, 'A历史世界');

  // 3) reset：删掉当前世界并放一个不同 levelName 的新世界；历史仍保持不变
  fs.rmSync(path.join(rootA, 'world-renamed'), { recursive: true, force: true });
  makeWorld(path.join(rootA, 'world'), { levelName: '重置后的新世界', regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  const afterReset = await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups/${snapA.id}`);
  assert.equal(afterReset.body.snapshot.world.relPath, 'world');
  assert.equal(afterReset.body.snapshot.world.levelName, 'A历史世界');
  assert.notEqual(afterReset.body.snapshot.world.levelName, '重置后的新世界');

  // 4) B 实例历史独立且保持自己的创建时世界事实
  const listB = await httpJson(base, admin, 'GET', `/api/v1/instances/${instB.id}/backups`);
  const itemB = listB.body.items.find((s) => s.id === snapB.id);
  assert.equal(itemB.world.relPath, 'world');
  assert.equal(itemB.world.levelName, 'B历史世界');
  assert.notEqual(itemA.worldId, itemB.worldId);

  // 5) legacy：把 A 快照 meta 改成无 world 的旧 schema，历史应 world:null + 保留 worldId，绝不从当前世界推导；
  //    同时 manifest/hash 必须保持不变。
  const metaPath = path.join(rootA, '.mc-tools', 'backups', snapA.id, 'meta.json');
  const metaBefore = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const manifestShaBefore = metaBefore.manifest.sha256;
  const manifestCountBefore = metaBefore.manifest.fileCount;
  const legacy = { ...metaBefore, schema: 'mc001.snapshot.v0' };
  delete legacy.world;
  fs.writeFileSync(metaPath, JSON.stringify(legacy, null, 2) + '\n');
  const legacyDetail = await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups/${snapA.id}`);
  assert.equal(legacyDetail.status, 200);
  const legacySnap = legacyDetail.body.snapshot;
  assert.equal(legacySnap.world, null);
  assert.equal(legacySnap.worldId, snapA.worldId);
  assert.equal(legacySnap.worldCapture, 'legacy-missing');
  assert.equal(legacySnap.metadataSchema, 'mc001.snapshot.v0');
  assert.equal(legacySnap.manifest.sha256, manifestShaBefore, 'manifest hash must not change');
  assert.equal(legacySnap.manifest.fileCount, manifestCountBefore);
  const verify = await httpJson(base, admin, 'POST', `/api/v1/instances/${instA.id}/backups/${snapA.id}/verify`, {});
  assert.equal(verify.status, 200);
  assert.equal(verify.body.ok, true, 'manifest/hash verification unaffected by additive legacy metadata');
  // legacy list 也 world:null，而不是拿当前世界的“重置后的新世界”
  const legacyList = await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups`);
  const legacyItem = legacyList.body.items.find((s) => s.id === snapA.id);
  assert.equal(legacyItem.world, null);
  assert.equal(legacyItem.worldCapture, 'legacy-missing');

  // Invalid metadata is not trusted and history cannot follow a symlink.
  for (const bad of [{ ...metaBefore, instanceId: instB.id }, { ...metaBefore, world: { ...metaBefore.world, relPath: 'C:\\outside' } }]) {
    fs.writeFileSync(metaPath, JSON.stringify(bad));
    const response = await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups/${snapA.id}`);
    assert.equal(response.body.snapshot.world, null);
  }
  fs.writeFileSync(metaPath, ' '.repeat(65537));
  assert.equal((await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups/${snapA.id}`)).body.snapshot.world, null);
  const outside = path.join(env.root, 'moved-meta.json');
  fs.writeFileSync(outside, JSON.stringify(metaBefore));
  fs.unlinkSync(metaPath);
  fs.symlinkSync(outside, metaPath);
  assert.equal((await httpJson(base, admin, 'GET', `/api/v1/instances/${instA.id}/backups/${snapA.id}`)).body.snapshot.world, null);

  // 6) ACL/local projection：scoped reader 只能读 A 的历史，读 B 403；响应不含绝对路径
  const scopedA = await httpJson(base, readerA, 'GET', `/api/v1/instances/${instA.id}/backups`);
  assert.equal(scopedA.status, 200);
  assert.ok(!JSON.stringify(scopedA.body).includes(rootA), 'scoped A response must not expose absolute root');
  const scopedB = await httpJson(base, readerA, 'GET', `/api/v1/instances/${instB.id}/backups`);
  assert.equal(scopedB.status, 403);
  const scopedBdetail = await httpJson(base, readerA, 'GET', `/api/v1/instances/${instB.id}/backups/${snapB.id}`);
  assert.equal(scopedBdetail.status, 403);

  // 7) B 历史在所有 A rename/reset/legacy 操作后仍独立不变
  const listB2 = await httpJson(base, admin, 'GET', `/api/v1/instances/${instB.id}/backups`);
  assert.deepEqual(listB2.body.items, listB.body.items);
});
