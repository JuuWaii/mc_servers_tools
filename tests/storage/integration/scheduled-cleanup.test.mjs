import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bootTestBackend, closeApp, httpJson, startApp } from './http-boot.mjs';
import { buildLevelDat } from '../lib/nbt.mjs';
import { createApp } from '../../../backend/server/app.js';
import { createTokenStore } from '../../../backend/auth/token.js';
import { getStorageService } from '../../../backend/storage/bootstrap.js';
import { acquireLock } from '../../../backend/storage/locks.js';

const retention = id => '/api/v1/instances/' + id + '/retention/';
const policy = { keepLast: 0 };
const start = 1_800_000_000_000;
const key = () => randomUUID();

async function fixture(t, { revoke = false } = {}) {
  const env = bootTestBackend('scheduled-cleanup');
  t.after(() => closeApp(env));
  const storage = getStorageService(env);
  const clock = { now: start };
  storage.snapshots.now = () => clock.now;
  function instance(name, paths) {
    const { id, isolation } = env.instanceService.create({ name, mcVersion: '1.21.4', core: 'vanilla' });
    for (const rel of paths) {
      const dir = path.join(isolation.rootDir, rel);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'level.dat'), buildLevelDat({ levelName: name + rel }));
    }
    const worlds = storage.discoverWorlds(id).worlds;
    return { id, root: isolation.rootDir, worlds: paths.map(rel => worlds.find(w => w.relPath === rel).id) };
  }
  const a = instance('Review', ['world', 'world2']), b = instance('Peer', ['world']);
  const [worldId, other] = a.worlds;
  const operator = key(), unrestricted = key(), reader = key(), writer = key();
  const sessions = [
    { token: operator, scopes: ['read', 'operate'], instanceIds: [a.id] },
    { token: unrestricted, scopes: ['read', 'operate'] },
    { token: reader, scopes: ['read'] }, { token: writer, scopes: ['operate'] },
  ];
  let base;
  const access = { revoked: false };
  if (revoke) {
    const store = createTokenStore(sessions);
    env.app = createApp({ config: env.config, services: env.services, bus: env.bus,
      tokenStore: { ...store, verify: header => access.revoked ? null : store.verify(header) } });
    await new Promise(resolve => env.app.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + env.app.server.address().port;
  } else ({ base } = await startApp(env, { sessions }));
  const route = retention(a.id);
  const call = (action, body, token = operator, id = a.id) =>
    httpJson(base, token, 'POST', retention(id) + 'scheduled-' + action, body);
  const input = { worldId, policy };
  const preview = async (body = input, session = operator) => {
    const response = await call('preview', body, session);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.review;
  };
  const apply = (review, body = input, session = operator, id = a.id) =>
    call('apply', { ...body, confirm: true, token: review.token }, session, id);
  async function snapshot(world = worldId, kind = 'scheduled', id = a.id) {
    const options = { worldId: world, clone: false };
    const row = await (kind === 'scheduled' ? storage.createScheduledSnapshot(id, options)
      : storage.createSnapshot(id, { ...options, kind }));
    return row.id;
  }
  function reference(id) {
    env.db.prepare(`INSERT INTO storage_restore_jobs (id, instance_id, snapshot_id, target_world_id, mode, state)
      VALUES (?, ?, ?, ?, 'sandbox', 'done')`).run(key(), a.id, id, worldId);
  }
  const state = id => env.db.prepare('SELECT state FROM storage_snapshots WHERE id=?').get(id).state;
  const seed = (id = key(), at = clock.now, status = 'ready') => storage.repo.insertSnapshot({
    instanceId: a.id, worldId, id, kind: 'scheduled', state: status, consistency: 'stopped',
    totalBytes: 50, createdAtMs: at, manifestSha256: 'd'.repeat(64),
  });
  return { env, storage, clock, a, b, worldId, other, base, route, call, input, preview, apply,
    operator, reader, writer, unrestricted, access, snapshot, reference, state, seed };
}

function stale(response) {
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.error.code, 'STORAGE_RETENTION_STALE');
  assert.equal(response.body.error.details, undefined);
}

test('scheduled review and cleanup use exactly the scheduler selection, including missing worlds and protected backups', async t => {
  const f = await fixture(t);
  const { storage, a, b, worldId, snapshot, reference, state } = f;
  const meta = await httpJson(f.base, f.operator, 'GET', '/api/v1/meta');
  assert.equal(meta.body.capabilities.scheduledCleanup, true);
  assert.deepEqual((await f.preview()).items, []);
  const older = await snapshot(), protectedId = await snapshot(), referenced = await snapshot();
  reference(referenced);
  const latest = await snapshot();
  const untouched = [await snapshot(f.other), await snapshot(b.worlds[0], 'scheduled', b.id)];
  for (const kind of ['manual', 'pre_restore', 'pre_upgrade', 'post_stop']) untouched.push(await snapshot(worldId, kind));
  f.seed(key(), start + 1, 'failed');
  f.seed(key(), start + 2, 'creating');
  fs.renameSync(path.join(a.root, 'world'), path.join(f.env.root, 'detached'));
  f.env.db.prepare("UPDATE storage_worlds SET status='missing' WHERE id=?").run(worldId);
  const body = { worldId, policy: { keepLast: 0, protectIds: [protectedId], maxAgeMs: null, maxTotalBytes: null } };
  const changes = () => f.env.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const review = await f.preview(body);
  assert.equal(changes(), before);
  assert.equal(review.worldId, worldId);
  assert.equal(review.evaluatedAtMs, start);
  assert.equal(review.expiresAtMs, start + 300_000);
  assert.match(review.token, /^[a-f0-9]{64}$/);
  assert.deepEqual(review.items.map(row => [row.snapshotId, row.action, row.reason]), [
    [latest, 'keep', 'latest'], [referenced, 'keep', 'referenced-by-restore'],
    [protectedId, 'keep', 'protected'], [older, 'delete', 'excess-count'],
  ]);
  for (const row of review.items) {
    assert.deepEqual(Object.keys(row).sort(), ['action', 'createdAtMs', 'reason', 'snapshotId', 'totalBytes']);
    assert.equal(row.totalBytes, storage.getSnapshot(a.id, row.snapshotId).manifest.totalBytes);
  }
  const automatic = storage.previewRetention(a.id, body.policy, { kind: 'scheduled', worldId, now: start });
  assert.deepEqual(automatic.delete.map(entry => entry.snapshot.id), [older]);
  const applied = await f.apply(review, body);
  assert.deepEqual(applied, { status: 200, body: { cleanup: { worldId, deletedIds: [older], skipped: [] } } });
  assert.equal(state(older), 'deleted');
  assert.equal(fs.existsSync(path.join(a.root, '.mc-tools', 'backups', older)), false);
  for (const id of [latest, protectedId, referenced, ...untouched]) assert.equal(state(id), 'ready');
  stale(await f.apply(review, body));
  assert.equal(f.env.instanceLocks.inspect(a.id), null);
  assert.equal(storage.isBusy(a.id).busy, false);
});

test('requires both scopes and the selected instance, binds one session, world, instance and policy', async t => {
  const f = await fixture(t);
  const old = await f.snapshot();
  await f.snapshot();
  for (const token of [f.reader, f.writer]) {
    assert.equal((await f.call('preview', f.input, token)).status, 403);
    assert.equal((await f.apply(await f.preview(), f.input, token)).status, 403);
  }
  assert.equal((await f.call('preview', f.input, f.operator, f.b.id)).status, 403);
  assert.equal((await f.apply(await f.preview(), f.input, f.operator, f.b.id)).status, 403);
  assert.equal((await f.call('preview', { ...f.input, worldId: f.b.worlds[0] })).status, 404);
  stale(await f.apply(await f.preview(), f.input, f.unrestricted));
  stale(await f.apply(await f.preview(f.input, f.unrestricted), { worldId: f.b.worlds[0], policy }, f.unrestricted, f.b.id));
  stale(await f.apply(await f.preview(), { worldId: f.other, policy }));
  stale(await f.apply(await f.preview(), { worldId: f.worldId, policy: { keepLast: 1 } }));
  stale(await f.apply({ token: 'invalid' }));
  assert.equal(f.state(old), 'ready');
});

test('new endpoints reject extra keys, duplicates, wrong types and path or method variants without falling into old apply', async t => {
  const f = await fixture(t);
  const old = await f.snapshot();
  await f.snapshot();
  const review = await f.preview();
  const apply = { ...f.input, token: review.token, confirm: true };
  for (const body of [undefined, null, {}, [], { policy }, { ...f.input, worldId: '' }, { ...f.input, worldId: 1 },
    { ...f.input, apply: true }, { ...f.input, force: false }, apply, { ...f.input, token: review.token }]) {
    assert.equal((await f.call('preview', body)).status, 400);
  }
  for (const invalid of [null, 'keep', [], {}, { ...policy, keepPreRestore: false }, { ...policy, kind: 'manual' },
    ...['keepLast', 'maxAgeMs', 'maxTotalBytes'].flatMap(field => ['0', false, -1, 0.8, Number.MAX_SAFE_INTEGER + 1]
      .map(value => ({ ...policy, [field]: value }))),
    { keepLast: null }, ...[null, '', [false], [''], ['../path'], [old, old]].map(protectIds => ({ ...policy, protectIds }))]) {
    for (const [action, body] of [['preview', f.input], ['apply', apply]]) {
      assert.equal((await f.call(action, { ...body, policy: invalid })).status, 400, JSON.stringify(invalid));
    }
  }
  for (const body of [f.input, { ...f.input, confirm: true }, { ...apply, confirm: 1 }, { ...apply, force: true }]) {
    assert.equal((await f.call('apply', body)).status, 400);
  }
  const route = f.route + 'scheduled-apply';
  const raw = body => fetch(f.base + route, { method: 'POST', headers: {
    'content-type': 'application/json', authorization: 'Bearer ' + f.operator,
  }, body });
  assert.equal((await raw(JSON.stringify(apply).replace('"keepLast":0', '"keepLast":2,"keepLast":0'))).status, 400);
  for (const literal of ['1.0', '-0', '1e-400', '2.0000000000000001']) {
    assert.equal((await raw(JSON.stringify(apply).replace('"keepLast":0', '"keepLast":' + literal))).status, 400);
  }
  assert.equal((await raw(' '.repeat(256 * 1024 + 1))).status, 413);
  assert.equal((await httpJson(f.base, f.operator, 'GET', route)).status, 405);
  for (const path of [route + '?force=1', route + '/apply', route + '/', route.replace('/instances/', '/storage/instances/')]) {
    assert.equal((await httpJson(f.base, f.operator, 'POST', path, apply)).status, 400);
  }
  assert.equal(f.state(old), 'ready');
});

test('over 200 same-time snapshots are complete and ordered, with capacity and restore protection across pages', async t => {
  const f = await fixture(t);
  const ids = Array.from({ length: 405 }, () => f.seed().id).sort().reverse();
  f.reference(ids[401]);
  const body = { worldId: f.worldId, policy: { keepLast: ids.length, maxTotalBytes: 200, protectIds: [ids[402]] } };
  const review = await f.preview(body);
  assert.deepEqual(review.items.map(row => row.snapshotId), ids);
  // Equal-age rows retain the scheduler's stable capacity tie-break. Its
  // oldest-first removal walks the existing descending ID order on ties.
  assert.deepEqual(review.items.filter(row => row.action === 'keep').map(row => [row.snapshotId, row.reason]), [
    [ids[0], 'latest'], [ids[401], 'referenced-by-restore'], [ids[402], 'protected'], [ids[404], 'keep-last'],
  ]);
  const deleted = review.items.filter(row => row.action === 'delete');
  assert.equal(deleted.length, 401);
  assert.ok(deleted.every(row => row.reason === 'over-capacity'));
  const automatic = f.storage.previewRetention(f.a.id, body.policy, { kind: 'scheduled', worldId: f.worldId, now: start });
  assert.deepEqual(new Set(automatic.delete.map(entry => entry.snapshot.id)), new Set(deleted.map(row => row.snapshotId)));
  // A change on the last page must invalidate the entire plan.
  f.reference(ids.at(-1));
  stale(await f.apply(review, body));
  assert.ok(ids.every(id => f.state(id) === 'ready'));
});

test('an oversized review fails explicitly and never truncates to a smaller approval', async t => {
  const f = await fixture(t);
  const approved = await f.preview();
  // Index-only fixture. No file operations should occur on either path.
  f.env.db.prepare(`WITH RECURSIVE n(j) AS (VALUES(1) UNION ALL SELECT j+1 FROM n WHERE j<4097)
    INSERT INTO storage_snapshots (id, instance_id, world_id, kind, consistency, state, created_at_ms,
      manifest_path, manifest_sha256, total_files, total_bytes)
    SELECT printf('00000000-0000-0000-0000-%012d',j), ?, ?, 'scheduled', 'stopped', 'ready', j, '', '', 0, 0 FROM n`)
    .run(f.a.id, f.worldId);
  const response = await f.call('preview', f.input);
  assert.equal(response.status, 413);
  assert.equal(response.body.error.code, 'STORAGE_RETENTION_LIMIT');
  assert.equal(response.body.review, undefined);
  stale(await f.apply(approved));
});

test('age crossings, deadline expiry, clock rollback and added or replaced records invalidate the entire review', async t => {
  const f = await fixture(t);
  f.clock.now = start - 1500;
  const oldest = await f.snapshot();
  f.clock.now = start - 1000;
  const border = await f.snapshot();
  f.clock.now = start;
  const latest = await f.snapshot();
  const body = { worldId: f.worldId, policy: { keepLast: 0, maxAgeMs: 1000 } };
  const review = await f.preview(body);
  assert.deepEqual(review.items.map(row => row.reason), ['latest', 'within-age', 'expired']);
  f.clock.now++;
  stale(await f.apply(review, body));
  assert.equal(f.state(oldest), 'ready', 'a previously expired row must also survive');

  const expiring = await f.preview();
  f.clock.now = expiring.expiresAtMs;
  stale(await f.apply(expiring));
  const beforeRollback = await f.preview();
  f.clock.now = start;
  stale(await f.apply(beforeRollback));
  const beforeReplacement = await f.preview();
  f.env.db.prepare('UPDATE storage_snapshots SET manifest_sha256=? WHERE id=?').run('0'.repeat(64), border);
  stale(await f.apply(beforeReplacement));
  const visible = await f.preview();
  f.reference(latest);
  assert.deepEqual((await f.preview()).items, visible.items, 'latest protection masks a new restore reference');
  stale(await f.apply(visible));
  const beforeAdd = await f.preview();
  f.env.instanceLocks.beforeAcquire = () => { f.seed(); };
  stale(await f.apply(beforeAdd));
  for (const id of [oldest, border, latest]) assert.equal(f.state(id), 'ready');
  assert.equal(f.env.instanceLocks.inspect(f.a.id), null);
});

test('a single-use approval survives neither a no-op nor concurrent duplicate confirmations', async t => {
  const f = await fixture(t);
  const old = await f.snapshot();
  const empty = await f.preview();
  assert.deepEqual((await f.apply(empty)).body.cleanup, { worldId: f.worldId, deletedIds: [], skipped: [] });
  stale(await f.apply(empty));
  await f.snapshot();
  const review = await f.preview();
  const results = await Promise.all([f.apply(review), f.apply(review)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(results.find(r => r.status === 200).body.cleanup.deletedIds, [old]);
  stale(results.find(r => r.status === 409));
});

test('storage exclusion, per-item protection and sanitized partial failures never authorize replay', async t => {
  const f = await fixture(t);
  const oldest = await f.snapshot(), protectedLater = await f.snapshot(), failed = await f.snapshot();
  const removable = await f.snapshot(), latest = await f.snapshot();
  const file = path.join(f.a.root, '.mc-tools', 'locks', 'snapshot.lock');
  const lock = acquireLock(file, { purpose: 'synthetic writer' });
  try {
    const busy = await f.apply(await f.preview());
    assert.equal(busy.status, 409);
    assert.equal(busy.body.error.code, 'STORAGE_LOCK_HELD');
    assert.ok(!JSON.stringify(busy.body).includes(f.a.root));
    assert.equal(f.state(removable), 'ready');
  } finally { lock.release(); }

  const { repo } = f.storage;
  const cas = repo.casSnapshotState.bind(repo);
  const evidence = [];
  repo.casSnapshotState = (instance, id, from, patch) => {
    if (from === 'ready') {
      evidence.push([id, fs.existsSync(file), f.env.instanceLocks.inspect(f.a.id)?.purpose,
        f.env.services.instanceMaintenance.isBusy(instance)]);
      if (id === failed) throw Object.assign(new Error(f.a.root), { code: 'PRIVATE_PATH' });
    }
    if (id === removable && patch.state === 'deleted') f.reference(protectedLater);
    return cas(instance, id, from, patch);
  };
  const review = await f.preview();
  const response = await f.apply(review);
  assert.deepEqual(response, { status: 200, body: { cleanup: {
    worldId: f.worldId, deletedIds: [removable, oldest], skipped: [
      { snapshotId: failed, code: 'STORAGE_SNAPSHOT_DELETE_FAILED' },
      { snapshotId: protectedLater, code: 'STORAGE_SNAPSHOT_PROTECTED' },
    ],
  } } });
  assert.deepEqual(evidence, [removable, failed, oldest].map(id => [id, true, 'storage-write', true]));
  for (const id of [failed, protectedLater, latest]) assert.equal(f.state(id), 'ready');
  stale(await f.apply(review));
  assert.equal(fs.existsSync(file), false);
  assert.equal(f.env.instanceLocks.inspect(f.a.id), null);

  // Even an entirely failed deletion leaves the same rows but consumes its approval.
  const again = await f.preview();
  assert.deepEqual((await f.apply(again)).body.cleanup.skipped, [{ snapshotId: failed, code: 'STORAGE_SNAPSHOT_DELETE_FAILED' }]);
  stale(await f.apply(again));
});

test('rechecks live permission after acquiring the write lock and before each delete', async t => {
  const f = await fixture(t, { revoke: true });
  const oldest = await f.snapshot(), middle = await f.snapshot(), latest = await f.snapshot();
  const review = await f.preview();
  f.env.instanceLocks.beforeAcquire = () => { f.access.revoked = true; };
  assert.equal((await f.apply(review)).status, 401);
  assert.equal(f.state(middle), 'ready');
  f.env.instanceLocks.beforeAcquire = null;
  f.access.revoked = false;
  const { repo } = f.storage;
  const cas = repo.casSnapshotState.bind(repo);
  repo.casSnapshotState = (instance, id, from, patch) => {
    if (patch.state === 'deleted') f.access.revoked = true;
    return cas(instance, id, from, patch);
  };
  assert.equal((await f.apply(await f.preview())).status, 401);
  assert.deepEqual([oldest, middle, latest].map(f.state), ['ready', 'deleted', 'ready']);
  assert.equal(f.storage.isBusy(f.a.id).busy, false);
  assert.equal(f.env.instanceLocks.inspect(f.a.id), null);
});

test('a target deleted while awaiting the operation lock is never opened for cleanup', async t => {
  const f = await fixture(t);
  const old = await f.snapshot();
  await f.snapshot();
  const review = await f.preview();
  f.env.instanceLocks.beforeAcquire = () => {
    f.env.db.prepare('UPDATE instance SET deleted_at_ms=? WHERE id=?').run(start, f.a.id);
  };
  assert.equal((await f.apply(review)).status, 404);
  assert.equal(f.state(old), 'ready');
  assert.equal(f.env.instanceLocks.inspect(f.a.id), null);
});

test('reindex and sandbox restore cannot race the approved pass and it never follows a replaced scheduled row', async t => {
  const f = await fixture(t);
  const old = await f.snapshot(), middle = await f.snapshot();
  await f.snapshot();
  const review = await f.preview();
  const { repo } = f.storage;
  const cas = repo.casSnapshotState.bind(repo);
  let blocked;
  repo.casSnapshotState = (instance, id, from, patch) => {
    if (id === middle && patch.state === 'deleted') {
      blocked = assert.rejects(f.storage.reindex(instance), { code: 'STORAGE_LOCK_HELD' });
      assert.throws(() => f.storage.restore(instance, { snapshotId: old, mode: 'sandbox' }), { code: 'STORAGE_LOCK_HELD' });
      f.env.db.prepare("UPDATE storage_snapshots SET kind='manual' WHERE id=?").run(old);
    }
    return cas(instance, id, from, patch);
  };
  const response = await f.apply(review);
  await blocked;
  assert.deepEqual(response.body.cleanup, { worldId: f.worldId, deletedIds: [middle],
    skipped: [{ snapshotId: old, code: 'STORAGE_RETENTION_STALE' }] });
  assert.equal(f.state(old), 'ready');
  assert.equal(f.storage.repo.getSnapshot(f.a.id, old).kind, 'manual');
});

test('disabled backups expose no capability and both new paths fail closed', async t => {
  const env = bootTestBackend('disabled-scheduled-cleanup', { backupsEnabled: false });
  t.after(() => closeApp(env));
  const { id } = env.instanceService.create({ name: 'No backups', mcVersion: '1.21.4', core: 'vanilla' });
  const { base, token } = await startApp(env);
  assert.equal((await httpJson(base, token, 'GET', '/api/v1/meta')).body.capabilities.scheduledCleanup, undefined);
  for (const action of ['preview', 'apply']) {
    assert.equal((await httpJson(base, token, 'POST', retention(id) + 'scheduled-' + action, {})).status, 501);
  }
});
