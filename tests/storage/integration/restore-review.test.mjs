import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bootTestBackend, startApp, closeApp, httpJson } from './http-boot.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { getStorageService } from '../../../backend/storage/bootstrap.js';

const worldOptions = { regionCount: 1, dimRegionCount: 0, playerdataCount: 0 };
const rootFor = instance => path.join(instance.isolation.rootDir, 'world');

test('restore review is read-only, identifies recorded and live worlds, and blocks unsafe submission', async (t) => {
  const env = bootTestBackend('archive-restore-review');
  t.after(() => closeApp(env));
  const instance = env.instanceService.create({ name: 'Restore review A', mcVersion: '1.21.4', core: 'paper' });
  const peer = env.instanceService.create({ name: 'Restore review B', mcVersion: '1.21.4', core: 'paper' });
  makeWorld(rootFor(instance), { ...worldOptions, levelName: 'Captured survival' });
  makeWorld(rootFor(peer), { ...worldOptions, levelName: 'Peer survival' });
  const peerFile = path.join(rootFor(peer), 'level.dat');
  const peerBytes = fs.readFileSync(peerFile);
  const tokens = [
    { token: 'a'.repeat(48), actor: 'admin', scopes: ['read', 'operate', 'admin'] },
    { token: 'b'.repeat(48), actor: 'reader', scopes: ['read'], instanceIds: [instance.id] },
  ];
  const { base, token } = await startApp(env, { sessions: tokens });
  const backups = id => `/api/v1/instances/${id}/backups`;
  const create = async id => {
    const response = await httpJson(base, token, 'POST', `${backups(id)}?sync=1`, { clone: false });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.snapshot;
  };
  const snapshot = await create(instance.id);
  const peerSnapshot = await create(peer.id);
  const route = `${backups(instance.id)}/${snapshot.id}/restore`;
  const getReview = async () => {
    const response = await httpJson(base, token, 'GET', route);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.review;
  };

  makeWorld(rootFor(instance), { ...worldOptions, levelName: 'Current survival' });
  const protectionMarker = path.join(rootFor(instance), 'protect-me.txt');
  fs.writeFileSync(protectionMarker, 'unchanged by review\n');
  const count = table => env.db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total;
  const before = [count('storage_snapshots'), count('storage_restore_jobs')];
  const ready = await getReview();
  assert.equal(ready.canRestore, true);
  assert.equal(ready.source.name, 'Captured survival');
  assert.equal(ready.target.name, 'Current survival');
  assert.equal(ready.target.folderName, 'world');
  assert.equal(ready.source.createdAtMs, snapshot.createdAtMs);
  assert.equal(ready.source.core.type, 'paper');
  assert.equal(ready.source.gameVersion, '1.21.4');
  assert.equal(ready.target.protectBeforeRestore, true);
  assert.equal(ready.source.sizeBytes, snapshot.manifest.totalBytes);
  assert.ok(ready.space.stage.availableBytes >= ready.space.stage.requiredBytes);
  assert.match(ready.revision, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(ready).includes(env.root));
  assert.deepEqual([count('storage_snapshots'), count('storage_restore_jobs')], before);
  assert.equal(fs.readFileSync(protectionMarker, 'utf8'), 'unchanged by review\n');

  const readOnly = await httpJson(base, tokens[1].token, 'GET', route);
  assert.deepEqual(readOnly.body.review.blockers, ['permission']);
  assert.equal(readOnly.body.review.revision, null);
  assert.equal((await httpJson(base, tokens[1].token, 'POST', route, {})).status, 403);
  assert.equal((await httpJson(base, tokens[1].token, 'GET', `${backups(peer.id)}/${peerSnapshot.id}/restore`)).status, 403);

  const storage = getStorageService({ services: env.services, config: env.config, bus: env.bus });
  const savedStatfs = storage.restores.quota.statfsSync;
  storage.restores.quota.statfsSync = () => ({ bavail: 1, bsize: 4096 });
  assert.ok((await getReview()).blockers.includes('space'));
  storage.restores.quota.statfsSync = savedStatfs;

  env.instances.setState(instance.id, 'running', null, Date.now());
  assert.ok((await getReview()).blockers.includes('stop'));
  env.instances.setState(instance.id, 'stopped', null, Date.now());

  makeWorld(rootFor(instance), { ...worldOptions, levelName: 'Upgraded survival', dataVersion: 5000, versionName: '1.22' });
  const incompatible = await getReview();
  assert.equal(incompatible.target.dataVersion, 5000);
  assert.ok(incompatible.blockers.includes('incompatible'));
  assert.deepEqual(incompatible.differences.find(item => item.field === 'world.dataVersion'), {
    field: 'world.dataVersion', kind: 'downgrade', source: 4189, target: 5000,
  });
  const refused = await httpJson(base, token, 'POST', route, { confirmVersionChange: true });
  assert.equal(refused.body.error.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.deepEqual([count('storage_snapshots'), count('storage_restore_jobs')], before);

  makeWorld(rootFor(instance), { ...worldOptions, levelName: 'Replaced since review' });
  const stale = await httpJson(base, token, 'POST', route, { expectedRevision: ready.revision });
  assert.equal(stale.body.error.code, 'STORAGE_RESTORE_REVIEW_CHANGED');
  assert.deepEqual([count('storage_snapshots'), count('storage_restore_jobs')], before);

  const jobId = randomUUID();
  env.db.prepare(`INSERT INTO storage_restore_jobs
    (id, instance_id, snapshot_id, target_world_id, mode, state, started_at_ms)
    VALUES (?, ?, ?, ?, 'production', 'swapping', ?)`).run(jobId, instance.id, snapshot.id, snapshot.worldId, Date.now());
  assert.ok((await getReview()).blockers.includes('pending'));
  assert.equal((await httpJson(base, token, 'POST', route, {})).body.error.code, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
  env.db.prepare('DELETE FROM storage_restore_jobs WHERE id=?').run(jobId);

  const approved = await getReview();
  const applied = await httpJson(base, token, 'POST', `${route}?sync=1`, { expectedRevision: approved.revision, preRestoreSnapshot: false, verifySample: 1 });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.restore.job.state, 'done');
  assert.ok(applied.body.restore.preRestoreSnapshotId);
  assert.equal(fs.existsSync(protectionMarker), false);
  assert.equal((await httpJson(base, token, 'GET', `${backups(instance.id)}?category=pre_restore`)).body.items.length, 1);
  assert.equal((await httpJson(base, token, 'GET', backups(peer.id))).body.items.length, 1);
  assert.deepEqual(fs.readFileSync(peerFile), peerBytes);
});
