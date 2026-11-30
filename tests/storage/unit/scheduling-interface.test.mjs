import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir, makeTestInstance, fakeRuntime } from '../helpers.mjs';
import { createStorageService } from '../../../backend/storage/index.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';
import { getStorageService, resetStorageServiceForTests } from '../../../backend/storage/bootstrap.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(label, options = {}) {
  const root = testDir(label);
  const inst = makeTestInstance(root, options.instance ?? {});
  const runtime = fakeRuntime([inst], options.runtime ?? {});
  const service = createStorageService({ repo: new InMemoryStorageRepository(), runtime, ...(options.deps ?? {}) });
  return { root, inst, runtime, service };
}

test('isBusy：hot quiesce 阻塞期间为 true（含 operationId），完成后为 false', async () => {
  let releaseQuiesce;
  const gate = new Promise((resolve) => {
    releaseQuiesce = resolve;
  });
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => {
      await gate;
      return { evidence: 'flush-ok' };
    },
    release: async () => {},
  };
  const { inst, service } = setup('busy-quiesce', { runtime: { running: true, adapter } });
  const creating = service.createSnapshot(inst.id, { mode: 'hot', clone: false, operationId: 'op-runtime-1' });
  let busy = service.isBusy(inst.id);
  for (let i = 0; i < 100 && !busy.busy; i++) {
    await sleep(5);
    busy = service.isBusy(inst.id);
  }
  assert.equal(busy.busy, true);
  assert.deepEqual(busy.kinds, ['snapshot']);
  assert.deepEqual(busy.operationIds, ['op-runtime-1']);
  releaseQuiesce();
  await creating;
  const after = service.isBusy(inst.id);
  assert.equal(after.busy, false);
  assert.deepEqual(after.operationIds, []);
});

test('createScheduledSnapshot：只接受 scheduled，返回 kind=scheduled；unsupported 运行中拒绝', async () => {
  const { inst, service } = setup('scheduled');
  const snapshot = await service.createScheduledSnapshot(inst.id, { clone: false });
  assert.equal(snapshot.kind, 'scheduled');
  assert.equal(snapshot.state, 'ready');

  assert.throws(() => service.createScheduledSnapshot(inst.id, { kind: 'manual' }), (e) => e.code === 'STORAGE_CONFIG_INVALID');

  const adapter = { capability: () => 'unsupported', quiesce: async () => ({}), release: async () => {} };
  const running = setup('scheduled-running', { runtime: { running: true, adapter } });
  await assert.rejects(running.service.createScheduledSnapshot(running.inst.id, { clone: false }), (e) => e.code === 'STORAGE_QUIESCE_UNSUPPORTED');
});

test('applyRetention：preview 不删除、返回结构；apply 删除并保留最新', async () => {
  const { inst, service } = setup('retention-api');
  for (let i = 0; i < 3; i++) await service.createSnapshot(inst.id, { kind: 'scheduled', clone: false });
  const preview = await service.applyRetention(inst.id, { keepLast: 1 }, { preview: true });
  assert.equal(preview.preview, true);
  assert.equal(preview.deleted.length, 2);
  assert.ok(preview.deleted.every((d) => d.preview === true));
  assert.equal(preview.kept.length, 1);
  assert.equal(service.listSnapshots(inst.id).items.length, 3, 'preview 不删任何快照');

  const applied = await service.applyRetention(inst.id, { keepLast: 1 });
  assert.equal(applied.preview, false);
  assert.equal(applied.deleted.length, 2);
  assert.equal(applied.kept.length, 1);
  assert.equal(service.listSnapshots(inst.id).items.length, 1);
});

test('bootstrap：同一 services 返回单例并挂到 services.storage；缺表明确报错不降级', () => {
  resetStorageServiceForTests();
  const repo = new InMemoryStorageRepository();
  const inst = { id: 'inst-x', rootDir: '/tmp/inst-x', mcVersion: '1.21.4', core: { type: 'paper' }, state: 'stopped' };
  const services = {
    instances: { get: (id) => (id === inst.id ? inst : null), db: null },
    instanceService: { getOrThrow: () => inst },
    storageRepository: repo,
  };
  const a = getStorageService({ services });
  const b = getStorageService({ services });
  assert.equal(a, b);
  assert.equal(services.storage, a);
  assert.equal(a.repoKind, 'injected');

  resetStorageServiceForTests();
  const noDb = { instances: { get: () => null }, instanceService: {} };
  assert.throws(() => getStorageService({ services: noDb }), (e) => e.code === 'STORAGE_DB_NOT_MIGRATED');
});

test('isBusy 覆盖 restore/retention 类型标记', async () => {
  const { inst, service } = setup('busy-kinds');
  await service.createSnapshot(inst.id, { clone: false });
  const snapshotId = service.listSnapshots(inst.id).items[0].id;
  const restoring = service.restore(inst.id, { snapshotId, preRestoreSnapshot: false });
  let seen = null;
  for (let i = 0; i < 200; i++) {
    const b = service.isBusy(inst.id);
    if (b.busy && b.kinds.includes('restore')) {
      seen = b;
      break;
    }
    await sleep(1);
  }
  assert.ok(seen, '恢复期间应能观察到 busy/restore');
  assert.ok(seen.operationIds.length >= 1);
  await restoring;
  assert.equal(service.isBusy(inst.id).busy, false);
});
