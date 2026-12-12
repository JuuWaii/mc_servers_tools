// Full daemon and HTTP routes, separate SQLite connections, synthetic worlds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../../backend/db/database.js';
import { buildManifest } from '../../../backend/storage/manifest.js';
import { SqliteStorageRepository } from '../../../backend/storage/repo.js';
import { legacyArchivePaths } from '../../../backend/storage/restore-recovery.js';
import { discoverWorlds } from '../../../backend/storage/worlds.js';
import { testDir } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';

const main = fileURLToPath(new URL('../../../backend/server/main.js', import.meta.url));
const migrations = fileURLToPath(new URL('../../../backend/db/migrations', import.meta.url));
const preload = fileURLToPath(new URL('../lib/restore-fault-preload.mjs', import.meta.url));
const marker = 'changed-after-backup.txt';

async function until(fn, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(40);
  }
  throw Error('time limit: ' + label);
}

async function setup(t, fault) {
  const data = testDir('restore-crash-' + fault);
  const token = randomBytes(32).toString('hex');
  const active = new Set();
  t.after(async () => {
    for (const run of active) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
      await run.exited;
    }
  });
  async function boot(injection = null, { crashBeforeListen = false } = {}) {
    const args = injection ? ['--import', preload, main] : [main];
    const child = spawn(process.execPath, args, { cwd: data, stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env.PATH, MC001_DATA_DIR: data, MC001_PORT: '0', MC001_TOKEN: token,
        MC001_BACKUPS_ENABLED: '1', ...(injection ? { MC001_TEST_RESTORE_FAULT: injection } : {}) } });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exited = once(child, 'exit');
    const run = { child, exited };
    active.add(run);
    void exited.then(() => active.delete(run));
    if (crashBeforeListen) {
      assert.deepEqual(await exited, [null, 'SIGKILL'], stderr);
      return;
    }
    const { port } = await until(() => {
      assert.equal(child.exitCode, null, stderr);
      assert.equal(child.signalCode, null, stderr);
      try {
        const record = JSON.parse(fs.readFileSync(path.join(data, 'daemon.json')));
        return record.pid === child.pid && record;
      } catch { return false; }
    }, 'daemon ready');
    async function request(method, route, body, status = 200) {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${route}`, {
        method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await res.json();
      assert.equal(res.status, status, JSON.stringify(result));
      return result;
    }
    const op = async id => (await request('GET', '/operations/' + id)).operation;
    return { request, child, exited, op,
      settle: id => until(async () => {
        const row = await op(id);
        return ['succeeded', 'failed', 'cancelled'].includes(row.state) && row;
      }, 'restore finish'),
      async shutdown() {
        child.kill('SIGTERM');
        assert.deepEqual(await exited, [0, null], stderr);
      } };
  }

  const server = await boot(fault);
  async function instance(name) {
    const created = (await server.request('POST', '/instances', { name, mcVersion: '1.20.4', core: 'vanilla' }, 201)).instance;
    const root = created.isolation.rootDir;
    fs.writeFileSync(path.join(root, 'server.properties'), 'level-name=world\n');
    const world = path.join(root, 'world');
    makeWorld(world, { regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
    return { id: created.id, root, world };
  }
  const a = await instance('Restore A');
  const b = await instance('Restore B');
  const bHash = (await buildManifest(b.world)).manifestHash;
  const source = await buildManifest(a.world);
  const endpoint = '/instances/' + a.id;
  const snapshot = (await server.request('POST', endpoint + '/backups?sync=1', { clone: false }, 201)).snapshot;
  fs.writeFileSync(path.join(a.world, marker), 'original before restore');
  const changed = await buildManifest(a.world);
  const restore = endpoint + '/backups/' + snapshot.id + '/restore';
  const jobs = '/storage/instances/' + a.id + '/restores';
  const worlds = '/storage/instances/' + a.id + '/worlds';
  const readDb = () => openDatabase(path.join(data, 'data/mc001.sqlite'), migrations);
  return {
    server, boot, data, a, b, bHash, source, changed, endpoint, restore, jobs, worlds, readDb,
    async assertPeer(server) {
      const eligibility = await server.request('GET', '/instances/' + b.id + '/startup-eligibility');
      assert.equal(eligibility.checks.find(entry => entry.code === 'STORAGE_RESTORE_CLEAR').ok, true);
      assert.equal((await buildManifest(b.world)).manifestHash, bHash);
    },
  };
}

function persisted(env) {
  const db = env.readDb();
  try {
    const row = db.prepare(`SELECT j.*, r.swap_json, r.operation_id FROM storage_restore_jobs j
      JOIN storage_restore_recovery r ON r.job_id=j.id WHERE j.instance_id=?`).get(env.a.id);
    const operation = db.prepare('SELECT state FROM operation WHERE id=?').get(row.operation_id);
    return { ...row, opState: operation.state, work: path.join(env.a.root, '.mc001-restore-' + row.id) };
  } finally { db.close(); }
}

async function runAndCut(env) {
  const post = env.server.request('POST', env.restore, { mode: 'production' }, 202)
    .catch(error => { if (!(error instanceof TypeError)) throw error; });
  assert.deepEqual(await env.server.exited, [null, 'SIGKILL']);
  await post;
  return persisted(env);
}

for (const fault of ['before-intent', 'before-first', 'between', 'after-publish', 'after-job']) {
  test(`hard exit at ${fault} converges after opening SQLite again`, { timeout: 30000 }, async t => {
    const env = await setup(t, fault);
    const pending = await runAndCut(env);
    assert.equal(pending.state, fault === 'after-job' ? 'done' : fault === 'before-intent' ? 'running' : 'swapping');
    assert.ok(['queued', 'running'].includes(pending.opState));
    if (fault === 'between') {
      assert.equal(fs.existsSync(env.a.world), false);
      assert.equal(fs.existsSync(path.join(pending.work, 'old', marker)), true);
      // Interrupt the recovery itself after it has moved the original back.
      await env.boot('during-recovery', { crashBeforeListen: true });
      assert.equal(persisted(env).state, 'swapping');
    }
    const server = await env.boot();
    const published = fault === 'after-publish' || fault === 'after-job';
    const job = (await server.request('GET', env.jobs)).items[0];
    assert.equal(job.state, published ? 'done' : 'failed');
    if (!published) assert.equal(job.errorCode, 'STORAGE_RESTORE_INTERRUPTED');
    assert.equal((await server.op(pending.operation_id)).state, published ? 'succeeded' : 'failed');
    assert.equal((await buildManifest(env.a.world)).manifestHash, (published ? env.source : env.changed).manifestHash);
    if (published) assert.equal(fs.readFileSync(path.join(pending.work, 'old', marker), 'utf8'), 'original before restore');
    assert.deepEqual((await server.request('GET', env.worlds)).items.map(world => world.relPath), ['world']);
    const gate = (await server.request('GET', env.endpoint + '/startup-eligibility')).checks
      .find(check => check.code === 'STORAGE_RESTORE_CLEAR');
    assert.equal(gate.ok, true);
    await env.assertPeer(server);
    await server.shutdown();
    t.diagnostic(JSON.stringify({ fault, job: job.state, rollbackDirectoryPreserved: published, peerUntouched: true }));
  });
}

for (const tamper of ['published-bytes', 'unexpected-live-directory']) {
  test(`unproven ${tamper} preserves all evidence and gates start and restore`, { timeout: 30000 }, async t => {
    const env = await setup(t, tamper === 'published-bytes' ? 'after-publish' : 'between');
    const pending = await runAndCut(env);
    if (tamper === 'published-bytes') fs.writeFileSync(path.join(env.a.world, 'external-change'), 'preserved');
    else {
      fs.mkdirSync(env.a.world);
      fs.writeFileSync(path.join(env.a.world, 'external-change'), 'preserved');
    }
    const server = await env.boot();
    const job = (await server.request('GET', env.jobs)).items[0];
    assert.equal(job.state, 'swapping');
    assert.equal(job.errorCode, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
    assert.equal((await server.op(pending.operation_id)).error.code, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
    const status = await server.request('GET', env.endpoint + '/startup-eligibility');
    assert.equal(status.eligibility, 'blocked');
    assert.equal(status.checks.find(item => item.code === 'STORAGE_RESTORE_CLEAR').ok, false);
    assert.equal((await server.request('POST', env.endpoint + '/actions', { action: 'start' }, 409)).error.code, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
    assert.equal((await server.request('POST', env.restore, { mode: 'production' }, 409)).error.code, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
    for (const copyWorld of [false, true]) {
      const denied = await server.request('POST', env.endpoint + '/clone', { name: 'Blocked', attemptId: randomUUID(), copyWorld }, 409);
      assert.equal(denied.error.code, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
    }
    const deletion = await server.request('DELETE', env.endpoint + '?confirm=Restore%20A&purgeData=true', null, 409);
    assert.equal(deletion.error.code, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
    assert.equal((await server.request('GET', '/instances')).items.length, 2);
    assert.equal(fs.readFileSync(path.join(env.a.world, 'external-change'), 'utf8'), 'preserved');
    assert.equal(fs.readFileSync(path.join(pending.work, 'old', marker), 'utf8'), 'original before restore');
    assert.equal(fs.existsSync(path.join(pending.work, 'data')), tamper === 'unexpected-live-directory');
    await env.assertPeer(server);
    await server.shutdown();
  });
}

test('legacy restore directories are filtered using exact recorded IDs, with no inferred rename or deletion', { timeout: 30000 }, async t => {
  const env = await setup(t, 'legacy');
  await env.server.shutdown();
  const db = env.readDb();
  const id = randomUUID();
  try {
    const snapshot = db.prepare('SELECT id,world_id FROM storage_snapshots WHERE instance_id=?').get(env.a.id);
    db.prepare(`INSERT INTO storage_restore_jobs(id,instance_id,snapshot_id,target_world_id,mode,state)
      VALUES (?,?,?,?,'production','running')`).run(id, env.a.id, snapshot.id, snapshot.world_id);
  } finally { db.close(); }
  const retired = env.a.world + '.old-' + id;
  fs.renameSync(env.a.world, retired);
  const independent = 'different.old-' + randomUUID();
  makeWorld(path.join(env.a.root, independent), { levelName: 'independent', regionCount: 0, dimRegionCount: 0, playerdataCount: 0 });
  const check = env.readDb();
  try {
    const excludedWorldPaths = legacyArchivePaths(new SqliteStorageRepository(check), env.a.id);
    assert.deepEqual(discoverWorlds(env.a.root, { excludedWorldPaths }).worlds.map(world => world.relPath), [independent]);
  } finally { check.close(); }
  const server = await env.boot();
  assert.equal((await server.request('GET', env.jobs)).items[0].errorCode, 'STORAGE_RESTORE_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(env.a.world), false);
  assert.equal(fs.existsSync(path.join(retired, marker)), true);
  assert.equal((await server.request('GET', env.worlds)).items.some(item => item.relPath === path.basename(retired)), false);
  await env.assertPeer(server);
  await server.shutdown();
});

for (const fault of ['restore-space', 'cancel-before-intent', 'hold-between']) {
  test(`ordinary HTTP restore at ${fault} protects cancellation and space boundaries`, { timeout: 30000 }, async t => {
    const env = await setup(t, fault);
    const { server } = env;
    const { operation } = await server.request('POST', env.restore, {}, 202);
    if (fault !== 'restore-space') {
      await until(async () => {
        const observed = await server.op(operation.id);
        return fault === 'hold-between' ? observed.cancellable === false && observed.state === 'running'
          : observed.progress?.phase === 'copy' && observed.cancellable;
      }, 'wait for cancellation boundary');
      const response = await server.request('POST', '/operations/' + operation.id + '/cancel', {}, fault === 'hold-between' ? 409 : 200);
      if (fault === 'hold-between') assert.equal(response.error.code, 'OPERATION_COMMITTING');
    }
    const op = await server.settle(operation.id);
    const job = await until(async () => {
      const current = (await server.request('GET', env.jobs)).items[0];
      return ['done', 'failed', 'cancelled'].includes(current.state) && current;
    }, 'restore job cleanup');
    assert.equal(job.state, fault === 'hold-between' ? 'done' : fault === 'restore-space' ? 'failed' : 'cancelled');
    assert.equal(op.state, fault === 'hold-between' ? 'succeeded' : fault === 'restore-space' ? 'failed' : 'cancelled');
    if (fault === 'restore-space') assert.equal(job.errorCode, 'STORAGE_INSUFFICIENT_SPACE');
    const hash = fault === 'hold-between' ? env.source.manifestHash : env.changed.manifestHash;
    assert.equal((await buildManifest(env.a.world)).manifestHash, hash);
    if (fault !== 'hold-between') assert.equal(fs.readdirSync(env.a.root).some(name => name.startsWith('.mc001-restore-')), false);
    await env.assertPeer(server);
    await server.shutdown();
  });
}

for (const fault of ['second-rename-eio', 'post-rename-sync-eio', 'missing-world']) {
  test(`ordinary restore resolves ${fault} by verified placement`, { timeout: 30000 }, async t => {
    const env = await setup(t, fault);
    const { server } = env;
    if (fault === 'missing-world') fs.rmSync(env.a.world, { recursive: true });
    const { operation } = await server.request('POST', env.restore, {}, 202);
    const failed = fault === 'second-rename-eio';
    const job = (await server.request('GET', env.jobs)).items;
    assert.ok(job.length <= 1);
    assert.equal((await server.settle(operation.id)).state, failed ? 'failed' : 'succeeded');
    const finished = (await server.request('GET', env.jobs)).items[0];
    assert.equal(finished.state, failed ? 'failed' : 'done');
    assert.equal((await buildManifest(env.a.world)).manifestHash, (failed ? env.changed : env.source).manifestHash);
    if (fault === 'missing-world') {
      assert.equal(finished.preRestoreSnapshotId, null);
      assert.equal(JSON.parse(finished.checksJson).oldWorldDir, null);
    }
    if (fault === 'post-rename-sync-eio') assert.equal(JSON.parse(finished.checksJson).recovered, true);
    await env.assertPeer(server);
    await server.shutdown();
  });
}
