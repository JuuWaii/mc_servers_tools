import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStorageRepository } from '../../../backend/storage/repo.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const MIGRATION = path.join(REPO_ROOT, 'backend/db/migrations/0005_storage_schema.sql');

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE instance (id TEXT PRIMARY KEY)');
  db.exec(fs.readFileSync(MIGRATION, 'utf8'));
  db.prepare('INSERT INTO instance (id) VALUES (?)').run('inst-1');
  return db;
}

test('SqliteStorageRepository：表未迁移时给出明确错误（storage 不自己迁移）', () => {
  const db = new DatabaseSync(':memory:');
  assert.throws(() => new SqliteStorageRepository(db), (e) => e.code === 'STORAGE_CONFIG_INVALID');
  db.close();
});

test('SqliteStorageRepository：worlds/snapshots/restore_jobs 读写与分页', () => {
  const db = freshDb();
  const repo = new SqliteStorageRepository(db);
  const world = repo.upsertWorld({
    id: '00000000-0000-4000-8000-000000000001',
    instanceId: 'inst-1',
    relPath: 'world',
    levelName: '主世界',
    dataVersion: 4189,
    versionName: '1.21.4',
    levelFingerprint: 'fp-1',
    firstSeenAtMs: 1000,
    lastSeenAtMs: 1000,
  });
  assert.equal(world.id, '00000000-0000-4000-8000-000000000001');
  assert.equal(repo.listWorlds('inst-1').length, 1);
  // 同路径 upsert 更新元数据而不新增
  repo.upsertWorld({ ...world, levelName: '主世界-改名', lastSeenAtMs: 2000 });
  assert.equal(repo.listWorlds('inst-1').length, 1);
  assert.equal(repo.getWorld('inst-1', world.id).levelName, '主世界-改名');

  const snapshotIds = [];
  for (let i = 0; i < 3; i++) {
    const id = `00000000-0000-4000-8000-00000000001${i}`;
    snapshotIds.push(id);
    repo.insertSnapshot({
      id,
      instanceId: 'inst-1',
      worldId: world.id,
      kind: 'manual',
      consistency: 'stopped',
      state: 'creating',
      createdAtMs: 3000 + i,
      gameVersion: '1.21.4',
      coreType: 'paper',
      coreVersion: '1.21.4-232',
      loaderType: null,
      loaderVersion: null,
      javaRuntimeId: 'java-21',
      javaVendor: 'temurin',
      javaBuild: '21.0.5+11',
      javaArch: 'aarch64',
      javaVerified: true,
      serverJarSha256: null,
      manifestFormat: 1,
      manifestPath: '',
      manifestSha256: '',
      totalFiles: 0,
      totalBytes: 0,
      cloneUsed: false,
      errorCode: null,
      errorMessage: null,
      parentSnapshotId: null,
    });
    repo.updateSnapshot('inst-1', id, {
      state: 'ready',
      completedAtMs: 4000 + i,
      manifestPath: 'manifest.jsonl.gz',
      manifestSha256: 'a'.repeat(64),
      totalFiles: 10,
      totalBytes: 1024,
      cloneUsed: true,
    });
  }
  const page1 = repo.listSnapshots('inst-1', { limit: 2 });
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextCursor);
  assert.equal(page1.items[0].id, snapshotIds[2]);
  assert.equal(page1.items[0].cloneUsed, 1);
  assert.equal(page1.items[0].javaVerified, true);
  const page2 = repo.listSnapshots('inst-1', { limit: 2, cursor: page1.nextCursor });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].id, snapshotIds[0]);

  repo.insertRestoreJob({
    id: '00000000-0000-4000-8000-0000000000aa',
    instanceId: 'inst-1',
    snapshotId: snapshotIds[0],
    targetWorldId: world.id,
    mode: 'production',
    state: 'running',
    startedAtMs: 5000,
    preRestoreSnapshotId: null,
    finishedAtMs: null,
    checksJson: null,
    errorCode: null,
    errorMessage: null,
  });
  repo.updateRestoreJob('inst-1', '00000000-0000-4000-8000-0000000000aa', { state: 'done', finishedAtMs: 6000, checksJson: '{"ok":true}' });
  const job = repo.getRestoreJob('inst-1', '00000000-0000-4000-8000-0000000000aa');
  assert.equal(job.state, 'done');
  assert.equal(job.checksJson, '{"ok":true}');
  assert.equal(repo.listRestoreJobs('inst-1').items.length, 1);
  db.close();
});
