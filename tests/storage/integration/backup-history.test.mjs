// R4 Round21：手动停服备份的 summary / history listing / version metadata，
// 覆盖多个隔离临时实例与实例内多个世界，用真实 HTTP API（进程内 backend + 真实 SQLite/路由）。
// 不启动 Minecraft、不读用户世界/预览。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootTestBackend, startApp, closeApp, httpJson, pollOperation } from './http-boot.mjs';
import { makeWorld } from '../lib/fixtures.mjs';

async function createInstance(base, token, body) {
  const res = await httpJson(base, token, 'POST', '/api/v1/instances', body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.instance;
}

async function createSnapshot(base, token, instanceId, body = {}) {
  const before = await httpJson(base, token, 'GET', `/api/v1/instances/${instanceId}/backups`);
  assert.equal(before.status, 200);
  const beforeIds = new Set(before.body.items.map((s) => s.id));
  const create = await httpJson(base, token, 'POST', `/api/v1/instances/${instanceId}/backups`, { kind: 'manual', clone: false, ...body });
  assert.equal(create.status, 202, JSON.stringify(create.body));
  const op = await pollOperation(base, token, create.body.operation.id);
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  const after = await httpJson(base, token, 'GET', `/api/v1/instances/${instanceId}/backups`);
  assert.equal(after.status, 200);
  const fresh = after.body.items.filter((s) => !beforeIds.has(s.id));
  assert.equal(fresh.length, 1, 'one new snapshot per create');
  return fresh[0];
}

test('R4 备份历史：多实例/多世界 manual snapshot 的 summary、history 分页与版本元数据', async (t) => {
  const env = bootTestBackend('backup-history');
  t.after(() => closeApp(env));
  const { token, base } = await startApp(env);

  // 两个隔离实例；A 有两个世界，B 一个世界（仅合成 fixture）
  const instA = await createInstance(base, token, { name: 'Round21 A', mcVersion: '1.21.4', core: 'paper' });
  const instB = await createInstance(base, token, { name: 'Round21 B', mcVersion: '1.20.6', core: 'vanilla' });
  for (const [inst, worlds] of [
    [instA, [{ dir: 'world', levelName: 'A 主世界' }, { dir: 'world2', levelName: 'A 资源世界' }]],
    [instB, [{ dir: 'world', levelName: 'B 主世界' }]],
  ]) {
    fs.writeFileSync(path.join(inst.isolation.rootDir, 'server.properties'), 'level-name=world\n');
    for (const w of worlds) {
      makeWorld(path.join(inst.isolation.rootDir, w.dir), { levelName: w.levelName, regionCount: 2, regionMiB: 1, dimRegionCount: 1, playerdataCount: 2 });
    }
  }

  const worldsA = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/worlds`);
  assert.equal(worldsA.status, 200);
  assert.equal(worldsA.body.items.length, 2, 'A must expose two worlds');
  const worldMain = worldsA.body.items.find((w) => w.relPath === 'world');
  const worldSecondary = worldsA.body.items.find((w) => w.relPath === 'world2');
  assert.ok(worldMain && worldSecondary);
  assert.notEqual(worldMain.id, worldSecondary.id);
  assert.equal(worldMain.kind, 'primary');

  // A: world 两个快照 + world2 一个快照；B: 一个快照
  const aSnap1 = await createSnapshot(base, token, instA.id, { worldRelPath: 'world' });
  const aSnap2 = await createSnapshot(base, token, instA.id, { worldRelPath: 'world2' });
  const aSnap3 = await createSnapshot(base, token, instA.id, { worldRelPath: 'world' });
  const bSnap = await createSnapshot(base, token, instB.id);

  for (const snap of [aSnap1, aSnap2, aSnap3, bSnap]) {
    assert.equal(snap.state, 'ready');
    assert.equal(snap.kind, 'manual');
    assert.equal(snap.consistency, 'stopped');
    assert.equal(typeof snap.createdAtMs, 'number');
    assert.equal(typeof snap.completedAtMs, 'number');
    assert.ok(snap.manifest && typeof snap.manifest.fileCount === 'number' && snap.manifest.fileCount > 0);
    assert.ok(typeof snap.manifest.totalBytes === 'number' && snap.manifest.totalBytes > 0);
  }

  // A 历史：默认列全部世界；version metadata 来自各自实例
  const aAll = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups`);
  assert.equal(aAll.status, 200);
  assert.equal(aAll.body.items.length, 3);
  assert.ok(aAll.body.items.every((s) => s.instanceId === instA.id));
  const byWorld = new Map();
  for (const s of aAll.body.items) byWorld.set(s.worldId, (byWorld.get(s.worldId) ?? 0) + 1);
  assert.equal(byWorld.get(worldMain.id), 2);
  assert.equal(byWorld.get(worldSecondary.id), 1);
  for (const s of aAll.body.items) {
    assert.equal(s.gameVersion, '1.21.4');
    assert.equal(s.core.type, 'paper');
    assert.ok('loader' in s.core && 'loaderVersion' in s.core);
    assert.ok(s.javaBinding && 'runtimeId' in s.javaBinding && 'arch' in s.javaBinding);
  }
  // createdAt 倒序（history listing）
  for (let i = 1; i < aAll.body.items.length; i++) {
    assert.ok(aAll.body.items[i - 1].createdAtMs >= aAll.body.items[i].createdAtMs);
  }

  // worldId 过滤：只回该世界；未知 world 返回 0
  const mainOnly = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?worldId=${encodeURIComponent(worldMain.id)}`);
  assert.equal(mainOnly.status, 200);
  assert.equal(mainOnly.body.items.length, 2);
  assert.ok(mainOnly.body.items.every((s) => s.worldId === worldMain.id));
  const secondaryOnly = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?worldId=${encodeURIComponent(worldSecondary.id)}`);
  assert.equal(secondaryOnly.body.items.length, 1);
  assert.equal(secondaryOnly.body.items[0].id, aSnap2.id);
  const unknownWorld = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?worldId=00000000-0000-4000-8000-000000000000`);
  assert.equal(unknownWorld.status, 200);
  assert.equal(unknownWorld.body.items.length, 0);

  // history 分页：limit=2 → 3 条分两页，无重复/遗漏
  const page1 = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?limit=2`);
  assert.equal(page1.status, 200);
  assert.equal(page1.body.items.length, 2);
  assert.ok(page1.body.nextCursor);
  const page2 = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`);
  assert.equal(page2.status, 200);
  assert.equal(page2.body.items.length, 1);
  assert.equal(page2.body.nextCursor, null);
  const exact = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?limit=2&category=manual&worldId=${worldMain.id}`);
  assert.equal(exact.body.items.length, 2);
  assert.equal(exact.body.nextCursor, null);
  assert.ok(exact.body.items.every(row => row.category === 'manual'));
  const unknown = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?category=unknown`);
  assert.deepEqual(unknown.body, { items: [], nextCursor: null });
  assert.equal((await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups?category=invalid`)).status, 400);
  const allIds = [...page1.body.items, ...page2.body.items].map((s) => s.id);
  assert.equal(new Set(allIds).size, 3);
  assert.deepEqual(new Set(allIds), new Set([aSnap1.id, aSnap2.id, aSnap3.id]));

  // summary vs detail：version/manifest/time/kind/consistency 一致
  for (const summary of aAll.body.items) {
    const detail = await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups/${summary.id}`);
    assert.equal(detail.status, 200);
    const d = detail.body.snapshot;
    for (const key of ['id', 'worldId', 'kind', 'consistency', 'state', 'gameVersion', 'createdAtMs', 'completedAtMs']) {
      assert.deepEqual(d[key], summary[key], `summary/detail mismatch for ${key}`);
    }
    assert.deepEqual(d.core, summary.core);
    assert.deepEqual(d.javaBinding, summary.javaBinding);
    assert.deepEqual(d.manifest, summary.manifest);
  }

  // B 隔离：只有自己的 1 条历史；A 列表不被 B 快照改变；world/instance 集合不相交
  const bAll = await httpJson(base, token, 'GET', `/api/v1/instances/${instB.id}/backups`);
  assert.equal(bAll.status, 200);
  assert.equal(bAll.body.items.length, 1);
  assert.equal(bAll.body.items[0].id, bSnap.id);
  assert.equal(bAll.body.items[0].gameVersion, '1.20.6');
  assert.equal(bAll.body.items[0].core.type, 'vanilla');
  const worldsB = await httpJson(base, token, 'GET', `/api/v1/instances/${instB.id}/worlds`);
  assert.equal(worldsB.status, 200);
  const bWorldIds = new Set(worldsB.body.items.map((w) => w.id));
  const aWorldIds = new Set(worldsA.body.items.map((w) => w.id));
  for (const id of bWorldIds) assert.equal(aWorldIds.has(id), false, 'world ids must not collide across instances');
  assert.equal((await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups`)).body.items.length, 3);

  // 历史世界事实现已 additive 捕获（来自 snapshot meta），legacy 时 world:null；详细 rename/reset/ACL 见
  // tests/storage/integration/backup-history-world-capture.test.mjs。
  const sample = aAll.body.items[0];
  const detail = (await httpJson(base, token, 'GET', `/api/v1/instances/${instA.id}/backups/${sample.id}`)).body.snapshot;
  assert.ok(sample.world, 'history summary must expose captured world metadata');
  assert.equal(sample.world.id, sample.worldId);
  assert.equal(sample.worldCapture, 'snapshot-meta');
  assert.equal(sample.metadataSchema, 'mc001.snapshot.v1');
  assert.deepEqual(detail.world, sample.world);
  assert.equal(sample.world.relPath, 'world');
  assert.equal(sample.world.levelName !== undefined, true);
});


test('import origin and world filters are applied before pagination and preserve the latest backup', async (t) => {
  const env = bootTestBackend('backup-import-category');
  t.after(() => closeApp(env));
  const { base, token } = await startApp(env);
  const instance = await createInstance(base, token, { name: 'Archive origin', mcVersion: '1.21.4', core: 'paper' });
  const route = `/api/v1/instances/${instance.id}`;
  const root = instance.isolation.rootDir;
  fs.writeFileSync(path.join(root, 'server.properties'), 'level-name=world\n');
  makeWorld(path.join(root, 'world'), { levelName: 'Primary', regionCount: 1, dimRegionCount: 0 });
  makeWorld(path.join(root, 'other'), { levelName: 'Secondary', regionCount: 1, dimRegionCount: 0 });
  const { body: { items } } = await httpJson(base, token, 'GET', `${route}/worlds`);
  const world = items.find(item => item.relPath === 'world');
  const other = items.find(item => item.relPath === 'other');
  const source = await createSnapshot(base, token, instance.id, { worldId: world.id });
  const auth = { authorization: `Bearer ${token}` };
  const exported = await fetch(`${base}${route}/backups/${source.id}/download`, { headers: auth });
  assert.equal(exported.status, 200);
  const bytes = Buffer.from(await exported.arrayBuffer());
  const imported = [];
  for (const target of [world, other, world]) {
    const result = await fetch(`${base}${route}/backups/import?worldId=${target.id}`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/gzip' }, body: bytes,
    });
    const payload = await result.json();
    assert.equal(result.status, 201, JSON.stringify(payload));
    imported.push(payload.snapshot);
    await createSnapshot(base, token, instance.id, { worldId: target.id });
  }
  const filter = `${route}/backups?limit=1&category=imported&worldId=${world.id}`;
  const first = await httpJson(base, token, 'GET', filter);
  assert.equal(first.body.items[0].id, imported[2].id);
  assert.equal(first.body.items[0].category, 'imported');
  assert.equal(first.body.items[0].deleteProtection, null);
  assert.ok(first.body.nextCursor);
  const last = await httpJson(base, token, 'GET', `${filter}&cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.equal(last.body.items[0].id, imported[0].id);
  assert.equal(last.body.nextCursor, null);
  const detail = await httpJson(base, token, 'GET', `${route}/backups/${imported[1].id}`);
  assert.equal(detail.body.snapshot.category, 'imported');
  const review = await httpJson(base, token, 'GET', `${route}/backups/${imported[1].id}/restore`);
  assert.equal(review.body.review.source.createdAtMs, source.createdAtMs);
  assert.equal(review.body.review.source.importedAtMs, imported[1].createdAtMs);
  assert.equal(review.body.review.source.name, 'Primary');
  assert.equal(review.body.review.target.name, 'Secondary');
  fs.renameSync(path.join(root, 'other'), path.join(root, '.detached-world'));
  const current = await httpJson(base, token, 'GET', `${route}/worlds`);
  assert.equal(current.body.items.find(item => item.id === other.id).present, false);
  const history = await httpJson(base, token, 'GET', `${route}/backups?category=imported&worldId=${other.id}`);
  assert.deepEqual(history.body.items.map(item => item.id), [imported[1].id]);
});
