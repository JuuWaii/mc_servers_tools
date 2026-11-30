// Round71 R4 production delete-failure safety: intact tree -> CAS restore ready;
// partial/uncertain -> existing failed state + typed recovery error (never fake ready/deleted);
// interrupted deleting state is recovered idempotently under the snapshot lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { testDir, makeTestInstance, fakeRuntime, fakeEvents } from '../helpers.mjs';
import { createStorageService } from '../../../backend/storage/index.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';

function setup(label) {
  const inst = makeTestInstance(testDir(label));
  const service = createStorageService({ repo: new InMemoryStorageRepository(), runtime: fakeRuntime([inst]), events: fakeEvents() });
  return { inst, service };
}
function backupDir(service, inst, snapId) {
  return path.join(service.snapshots.layoutFor(inst.id).layout.backups, snapId);
}
async function twoSnapshots(service, inst) {
  await service.createSnapshot(inst.id, { kind: 'manual', clone: false });
  await service.createSnapshot(inst.id, { kind: 'manual', clone: false });
  const items = service.listSnapshots(inst.id).items;
  return { latest: items[0], oldest: items[items.length - 1] };
}

test('intact snapshot after rm failure: CAS restores ready, no fake delete', async () => {
  const { inst, service } = setup('delete-intact');
  const { oldest } = await twoSnapshots(service, inst);
  const dir = backupDir(service, inst, oldest.id);
  fs.chmodSync(dir, 0o500);
  try {
    await assert.rejects(
      service.removeSnapshot(inst.id, oldest.id),
      (e) => e.code === 'STORAGE_SNAPSHOT_DELETE_FAILED_RESTORED' && e.details?.state === 'ready',
    );
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  const row = service.listSnapshots(inst.id).items.find((s) => s.id === oldest.id);
  assert.equal(row.state, 'ready');
  const verified = await service.verifySnapshot(inst.id, oldest.id, { sample: null });
  assert.equal(verified.ok, true);
  assert.equal(service.listSnapshots(inst.id).items.length, 2, 'failed delete must not fake deleted');
  await service.removeSnapshot(inst.id, oldest.id);
  assert.equal(service.listSnapshots(inst.id).items.length, 1);
});

test('partial/uncertain snapshot after rm failure: existing failed state + typed recovery error, never ready/deleted', async () => {
  const { inst, service } = setup('delete-partial');
  const { oldest } = await twoSnapshots(service, inst);
  const dir = backupDir(service, inst, oldest.id);
  fs.chmodSync(path.join(dir, 'data'), 0o500);
  try {
    await assert.rejects(
      service.removeSnapshot(inst.id, oldest.id),
      (e) => e.code === 'STORAGE_SNAPSHOT_DELETE_RECOVERY_REQUIRED' && e.details?.state === 'failed',
    );
  } finally {
    fs.chmodSync(path.join(dir, 'data'), 0o700);
  }
  const row = service.listSnapshots(inst.id).items.find((s) => s.id === oldest.id);
  assert.equal(row.state, 'failed');
  assert.notEqual(row.state, 'ready');
  assert.notEqual(row.state, 'deleted');
  await assert.rejects(service.verifySnapshot(inst.id, oldest.id, {}), (e) => e.code === 'STORAGE_INVALID_SNAPSHOT');
  assert.equal(service.listSnapshots(inst.id).items.length, 2, 'partial delete must remain visible');
});

test('interrupted deleting state: intact tree is recovered idempotently then delete succeeds', async () => {
  const { inst, service } = setup('delete-restart');
  const { oldest } = await twoSnapshots(service, inst);
  const changed = service.repo.casSnapshotState(inst.id, oldest.id, 'ready', {
    state: 'deleting', errorCode: 'STORAGE_SNAPSHOT_DELETE_IN_PROGRESS', errorMessage: 'interrupted',
  });
  assert.equal(changed, true);
  const result = await service.removeSnapshot(inst.id, oldest.id);
  assert.equal(result.deleted, true);
  assert.equal(service.listSnapshots(inst.id).items.some((s) => s.id === oldest.id), false);
  assert.equal(service.listSnapshots(inst.id).items.length, 1);
});

test('interrupted deleting state with absent dir completes as deleted (no fake for nonempty)', async () => {
  const { inst, service } = setup('delete-missing-dir');
  const { oldest } = await twoSnapshots(service, inst);
  const dir = backupDir(service, inst, oldest.id);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(service.repo.casSnapshotState(inst.id, oldest.id, 'ready', { state: 'deleting' }), true);
  const result = await service.removeSnapshot(inst.id, oldest.id);
  assert.equal(result.deleted, true);
  assert.equal(result.recovered, true);
  assert.equal(service.listSnapshots(inst.id).items.some((s) => s.id === oldest.id), false);
});

test('actual SqliteStorageRepository: CAS deletion recovery persists ready/failed with real DB', async () => {
  const MIGRATIONS = new URL('../../../backend/db/migrations/', import.meta.url);
  const { openDatabase } = await import('../../../backend/db/database.js');
  const { SqliteStorageRepository } = await import('../../../backend/storage/repo.js');
  const { InstanceRepository } = await import('../../../backend/db/repositories.js');
  const inst = makeTestInstance(path.join(testDir('delete-sqlite'), randomUUID()));
  const db = openDatabase(path.join(inst.rootDir, '..', 'delete.sqlite'), MIGRATIONS.pathname);
  try {
    const repo = new SqliteStorageRepository(db);
    new InstanceRepository(db).insert({
      id: inst.id, name: inst.name, mcVersion: inst.mcVersion, core: inst.core.type, coreVersion: inst.core.version,
      loader: inst.core.loader, loaderVersion: inst.core.loaderVersion, rootDir: inst.rootDir,
      javaBindingId: inst.javaBindingId, port: null, state: 'stopped', stateReason: null,
      createdAtMs: Date.now(), updatedAtMs: Date.now(), deletedAtMs: null,
    });
    const service = createStorageService({ repo, runtime: fakeRuntime([inst]), events: fakeEvents() });
    await service.createSnapshot(inst.id, { kind: 'manual', clone: false });
    await service.createSnapshot(inst.id, { kind: 'manual', clone: false });
    const oldest = service.listSnapshots(inst.id).items.at(-1);
    const dir = backupDir(service, inst, oldest.id);
    fs.chmodSync(dir, 0o500);
    try {
      await assert.rejects(
        service.removeSnapshot(inst.id, oldest.id),
        (e) => e.code === 'STORAGE_SNAPSHOT_DELETE_FAILED_RESTORED',
      );
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    assert.equal(repo.getSnapshot(inst.id, oldest.id).state, 'ready');
    await service.removeSnapshot(inst.id, oldest.id);
    assert.equal(service.listSnapshots(inst.id).items.length, 1);

    // Same real SQLite repo: partial/uncertain failure persists the existing
    // failed state, not a new schema state and never deleted.
    await service.createSnapshot(inst.id, { kind: 'manual', clone: false });
    const partial = service.listSnapshots(inst.id).items.at(-1);
    const partialDir = backupDir(service, inst, partial.id);
    fs.chmodSync(path.join(partialDir, 'data'), 0o500);
    try {
      await assert.rejects(
        service.removeSnapshot(inst.id, partial.id),
        (e) => e.code === 'STORAGE_SNAPSHOT_DELETE_RECOVERY_REQUIRED' && e.details?.state === 'failed',
      );
    } finally {
      fs.chmodSync(path.join(partialDir, 'data'), 0o700);
    }
    assert.equal(repo.getSnapshot(inst.id, partial.id).state, 'failed');
  } finally {
    db.close();
  }
});
