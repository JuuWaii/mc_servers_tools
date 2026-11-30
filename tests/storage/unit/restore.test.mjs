import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir, makeTestInstance, fakeRuntime, fakeEvents } from '../helpers.mjs';
import { createStorageService } from '../../../backend/storage/index.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';
import { buildManifest } from '../../../backend/storage/manifest.js';

function setup(label, options = {}) {
  const root = testDir(label);
  const inst = makeTestInstance(root, options.instance ?? {});
  const runtime = fakeRuntime([inst], options.runtime ?? {});
  const events = fakeEvents();
  const service = createStorageService({ repo: new InMemoryStorageRepository(), runtime, events, ...(options.deps ?? {}) });
  return { root, inst, runtime, events, service };
}

async function worldManifest(inst) {
  return buildManifest(path.join(inst.rootDir, 'world'));
}

test('生产恢复：停机→先做 pre_restore→校验→原子替换；失败不动原世界', async () => {
  const { inst, runtime, service } = setup('restore-ok');
  await service.createSnapshot(inst.id, { kind: 'manual', clone: false });
  const baseline = await worldManifest(inst);
  const snapshotId = service.listSnapshots(inst.id).items[0].id;

  // 修改世界
  const fd = fs.openSync(path.join(inst.rootDir, 'world', 'region', 'r.0.0.mca'), 'r+');
  fs.writeSync(fd, Buffer.from([0xaa, 0xbb]), 0, 2, 0);
  fs.closeSync(fd);
  fs.writeFileSync(path.join(inst.rootDir, 'server.properties'), 'level-name=world\nmotd=changed\n');
  const changed = await worldManifest(inst);
  assert.notEqual(changed.manifestHash, baseline.manifestHash);

  const result = await service.restore(inst.id, { snapshotId });
  assert.ok(result.preRestoreSnapshotId, '默认应创建 pre_restore 快照');
  assert.ok(fs.existsSync(result.oldWorldDir), '旧世界目录保留用于回滚');
  const restored = await worldManifest(inst);
  assert.equal(restored.manifestHash, baseline.manifestHash);
  const snapshots = service.listSnapshots(inst.id).items;
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots.some((s) => s.kind === 'pre_restore'), true);
  assert.deepEqual(service.listRestoreJobs(inst.id).items[0].state, 'done');
});

test('版本不兼容：production 默认/显式 confirm 都拒绝，sandbox 显式确认才允许', async () => {
  const { inst, service } = setup('restore-version');
  await service.createSnapshot(inst.id, { clone: false });
  const snapshotId = service.listSnapshots(inst.id).items[0].id;
  inst.mcVersion = '1.20.6';
  await assert.rejects(service.restore(inst.id, { snapshotId }), (e) => e.code === 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  await assert.rejects(
    service.restore(inst.id, { snapshotId, confirmVersionChange: true }),
    (e) => e.code === 'STORAGE_RESTORE_VERSION_INCOMPATIBLE' && e.details?.productionConfirmationRejected === true,
  );
  const result = await service.restore(inst.id, { snapshotId, mode: 'sandbox', confirmVersionChange: true });
  assert.equal(result.job.state, 'done');
  assert.equal(result.job.mode, 'sandbox');
  assert.equal(result.compat.compatible, false);
  assert.ok(result.compat.differences.some((d) => d.field === 'gameVersion'));
});

test('沙箱恢复：只复制到 sandbox，不替换当前世界', async () => {
  const { inst, service } = setup('restore-sandbox');
  await service.createSnapshot(inst.id, { clone: false });
  const before = await worldManifest(inst);
  const snapshotId = service.listSnapshots(inst.id).items[0].id;
  const result = await service.restore(inst.id, { snapshotId, mode: 'sandbox' });
  assert.ok(fs.existsSync(path.join(result.sandboxDir, 'data', 'level.dat')));
  const after = await worldManifest(inst);
  assert.equal(after.manifestHash, before.manifestHash);
});

test('恢复失败：pre_restore 失败时原世界不变、job=failed', async () => {
  let failQuota = false;
  const { inst, service } = setup('restore-fail', {
    deps: {
      statfsSync: () => ({ bsize: 4096, bavail: failQuota ? 10 : 1024 * 1024 }),
    },
  });
  await service.createSnapshot(inst.id, { clone: false });
  const snapshotId = service.listSnapshots(inst.id).items[0].id;
  const before = await worldManifest(inst);
  failQuota = true;
  await assert.rejects(service.restore(inst.id, { snapshotId }), (e) => e.code === 'STORAGE_INSUFFICIENT_SPACE');
  const after = await worldManifest(inst);
  assert.equal(after.manifestHash, before.manifestHash);
  const job = service.listRestoreJobs(inst.id).items[0];
  assert.equal(job.state, 'failed');
});

test('运行中恢复：本 slice 拒绝 INSTANCE_RUNNING，不自动 stop', async () => {
  const { inst, runtime, service } = setup('restore-stop', { runtime: { running: false, adapter: null } });
  await service.createSnapshot(inst.id, { clone: false });
  const snapshotId = service.listSnapshots(inst.id).items[0].id;
  runtime.state.running.set(inst.id, true);
  await assert.rejects(service.restore(inst.id, { snapshotId }), (e) => e.code === 'INSTANCE_RUNNING');
  assert.deepEqual(runtime.state.stopCalls, [], '本 slice 不得自动 stop');
});

test('同 game/core Fabric loaderVersion 变更：production/preflight 硬拒绝，sandbox confirm 才允许', async () => {
  const { inst, service } = setup('restore-loader-version', {
    instance: { core: { type: 'fabric', version: '1.21.4', loader: 'fabric', loaderVersion: '0.16.10' } },
  });
  await service.createSnapshot(inst.id, { clone: false });
  const snapshotId = service.listSnapshots(inst.id).items[0].id;
  inst.core.loaderVersion = '0.16.11';
  const pre = await service.preflightRestore(inst.id, { snapshotId, mode: 'production' }).catch((e) => e);
  assert.equal(pre.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(pre.details.differences.some((d) => d.field === 'core.loaderVersion' && d.kind === 'loader-version-mismatch'));
  await assert.rejects(
    service.restore(inst.id, { snapshotId, confirmVersionChange: true }),
    (e) => e.code === 'STORAGE_RESTORE_VERSION_INCOMPATIBLE',
  );
  const sandbox = await service.restore(inst.id, { snapshotId, mode: 'sandbox', confirmVersionChange: true });
  assert.equal(sandbox.job.mode, 'sandbox');
  assert.ok(sandbox.compat.differences.some((d) => d.field === 'core.loaderVersion'));
});

test('loader 消失/新增/loaderVersion 缺失：label missing-provenance；paper 无 loader 仍兼容', async () => {
  const { inst, service } = setup('restore-loader-missing', {
    instance: { core: { type: 'fabric', version: '1.21.4', loader: 'fabric', loaderVersion: '0.16.10' } },
  });
  await service.createSnapshot(inst.id, { clone: false });
  const sid = service.listSnapshots(inst.id).items[0].id;
  inst.core.loader = null;
  inst.core.loaderVersion = null;
  const gone = await service.preflightRestore(inst.id, { snapshotId: sid }).catch((e) => e);
  assert.equal(gone.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(gone.details.differences.some((d) => d.field === 'core.loader' && d.kind === 'missing-provenance'));

  // Newly declared loader (snapshot had intentionally missing provenance) must not be skipped.
  const declared = setup('restore-loader-newly-declared', {
    instance: { core: { type: 'fabric', version: '1.21.4', loader: null, loaderVersion: null } },
  });
  await declared.service.createSnapshot(declared.inst.id, { clone: false });
  const declaredSid = declared.service.listSnapshots(declared.inst.id).items[0].id;
  declared.inst.core.loader = 'fabric';
  declared.inst.core.loaderVersion = '0.16.10';
  const added = await declared.service.preflightRestore(declared.inst.id, { snapshotId: declaredSid }).catch((e) => e);
  assert.equal(added.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(added.details.differences.some((d) => d.field === 'core.loader' && d.kind === 'missing-provenance'));

  const paper = setup('restore-loader-paper-ok').service;
  const paperInst = paper.runtime.get('inst-test');
  await paper.createSnapshot(paperInst.id, { clone: false });
  const paperSid = paper.listSnapshots(paperInst.id).items[0].id;
  const ok = await paper.preflightRestore(paperInst.id, { snapshotId: paperSid, mode: 'production' });
  assert.equal(ok.compat.compatible, true);
});

test('immutable meta 与 snapshot row game/core 不一致：preflight 标记 meta-row-disagreement', async () => {
  const { inst, service } = setup('restore-meta-row-drift');
  await service.createSnapshot(inst.id, { clone: false });
  const sid = service.listSnapshots(inst.id).items[0].id;
  service.repo.updateSnapshot(inst.id, sid, { gameVersion: '1.20.4', coreType: 'fabric' });
  const err = await service.preflightRestore(inst.id, { snapshotId: sid, mode: 'production' }).catch((e) => e);
  assert.equal(err.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(err.details.differences.some((d) => d.field === 'snapshot.meta.gameVersion' && d.kind === 'meta-row-disagreement'));
  assert.ok(err.details.differences.some((d) => d.field === 'snapshot.meta.core.type' && d.kind === 'meta-row-disagreement'));
});

test('core.version：双方已知且不同硬拒绝；一侧缺失为 caveat 不破坏同版本恢复', async () => {
  const { inst, service } = setup('restore-core-version', {
    instance: { core: { type: 'paper', version: '1.21.4-232', loader: null, loaderVersion: null } },
  });
  await service.createSnapshot(inst.id, { clone: false });
  const sid = service.listSnapshots(inst.id).items[0].id;
  inst.core.version = '1.21.4-233';
  const bad = await service.preflightRestore(inst.id, { snapshotId: sid }).catch((e) => e);
  assert.equal(bad.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(bad.details.differences.some((d) => d.field === 'core.version' && d.kind === 'core-version-mismatch'));

  const caveatSetup = setup('restore-core-version-caveat', {
    instance: { core: { type: 'paper', version: '1.21.4-232', loader: null, loaderVersion: null } },
  });
  await caveatSetup.service.createSnapshot(caveatSetup.inst.id, { clone: false });
  const caveatSid = caveatSetup.service.listSnapshots(caveatSetup.inst.id).items[0].id;
  caveatSetup.inst.core.version = null;
  const ok = await caveatSetup.service.preflightRestore(caveatSetup.inst.id, { snapshotId: caveatSid });
  assert.equal(ok.compat.compatible, true);
  assert.ok(ok.compat.warnings.some((w) => w.field === 'core.version' && w.kind === 'missing-provenance' && w.caveat === true));
});

test('unknown game/core fail closed before any restore job', async () => {
  const { inst, service } = setup('restore-unknown-provenance');
  await service.createSnapshot(inst.id, { clone: false });
  const sid = service.listSnapshots(inst.id).items[0].id;
  inst.mcVersion = 'not-a-version';
  const badGame = await service.preflightRestore(inst.id, { snapshotId: sid }).catch((e) => e);
  assert.equal(badGame.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(badGame.details.differences.some((d) => d.field === 'gameVersion' && d.kind === 'missing-or-unknown-provenance'));
  assert.equal(service.listRestoreJobs(inst.id).items.length, 0);

  const coreSetup = setup('restore-unknown-core');
  await coreSetup.service.createSnapshot(coreSetup.inst.id, { clone: false });
  const coreSid = coreSetup.service.listSnapshots(coreSetup.inst.id).items[0].id;
  coreSetup.inst.core.type = 'custom-core';
  const badCore = await coreSetup.service.preflightRestore(coreSetup.inst.id, { snapshotId: coreSid }).catch((e) => e);
  assert.equal(badCore.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(badCore.details.differences.some((d) => d.field === 'core.type' && d.kind === 'missing-or-unknown-provenance'));
  assert.equal(coreSetup.service.listRestoreJobs(coreSetup.inst.id).items.length, 0);
});
