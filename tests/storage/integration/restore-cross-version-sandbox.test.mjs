// Round50: cross-version/loader restore gating + sandbox (test target) must never
// modify the live/running source. Synthetic temp world only; no game/real roots.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { bootTestBackend, startApp, closeApp, httpJson, pollOperation } from './http-boot.mjs';
import { makeWorld } from '../lib/fixtures.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
function tree(root) {
  const rows = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) rows.push([rel, fs.statSync(abs).size, sha(fs.readFileSync(abs))]);
      else throw new Error(`unexpected ${abs}`);
    }
  })(root);
  return { rows, digest: sha(JSON.stringify(rows)) };
}

test('cross-version production gating + sandbox negative/confirmed target never mutates live source', async (t) => {
  const env = bootTestBackend('restore-cross-version-sandbox');
  t.after(() => closeApp(env));
  const inst = env.instanceService.create({ name: 'Cross Version Sandbox', mcVersion: '1.21.4', core: 'fabric', loader: 'fabric', loaderVersion: '0.16.10' });
  const root = inst.isolation.rootDir;
  fs.writeFileSync(path.join(root, 'server.properties'), 'level-name=world\n');
  makeWorld(path.join(root, 'world'), { regionCount: 4, regionMiB: 1, dimRegionCount: 1, playerdataCount: 3 });
  const { base, token } = await startApp(env);

  const create = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups`, { kind: 'manual', clone: false, reusePreviousManifest: false });
  assert.equal(create.status, 202, JSON.stringify(create.body));
  assert.equal((await pollOperation(base, token, create.body.operation.id)).state, 'succeeded');
  const list = await httpJson(base, token, 'GET', `/api/v1/instances/${inst.id}/backups`);
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  const snapshotId = list.body.items[0].id;
  const baseline = tree(path.join(root, 'world'));

  // Controlled test mutation of the live source, then make current instance
  // version/core/loader differ from the snapshot metadata.
  fs.writeFileSync(path.join(root, 'world', 'live-mutated.txt'), 'live mutated after snapshot\n');
  const mutated = tree(path.join(root, 'world'));
  assert.notEqual(mutated.digest, baseline.digest);
  env.instances.db.prepare('UPDATE instance SET mc_version=?, core=?, loader=? WHERE id=?')
    .run('1.20.4', 'paper', 'paper', inst.id);

  // Production gate: mismatch must be rejected before any world swap.
  const prod = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups/${snapshotId}/restore`, { mode: 'production' });
  assert.equal(prod.status, 409, JSON.stringify(prod.body));
  assert.equal(prod.body?.error?.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.equal(tree(path.join(root, 'world')).digest, mutated.digest, 'production rejection changed live source');
  // Production must reject even when the caller explicitly confirms a mismatch.
  const prodConfirmed = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups/${snapshotId}/restore`, {
    mode: 'production', confirmVersionChange: true,
  });
  assert.equal(prodConfirmed.status, 409, JSON.stringify(prodConfirmed.body));
  assert.equal(prodConfirmed.body?.error?.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.equal(tree(path.join(root, 'world')).digest, mutated.digest, 'production confirmed rejection changed live source');

  // Mark running without launching anything; sandbox mode is the test target
  // and must not require or mutate the running/live instance.
  env.instances.setState(inst.id, 'running', null, Date.now());
  env.services.processManager.children.set(inst.id, { child: { pid: process.pid }, startedAtMs: Date.now(), stopping: false });
  try {
    const sandboxBad = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups/${snapshotId}/restore`, { mode: 'sandbox' });
    assert.equal(sandboxBad.status, 409, JSON.stringify(sandboxBad.body));
    assert.equal(sandboxBad.body?.error?.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
    assert.equal(tree(path.join(root, 'world')).digest, mutated.digest, 'sandbox rejection changed live source');

    const sandbox = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups/${snapshotId}/restore`, {
      mode: 'sandbox', confirmVersionChange: true,
    });
    assert.equal(sandbox.status, 200, JSON.stringify(sandbox.body));
    const restore = sandbox.body.restore;
    assert.equal(restore.compat.compatible, false);
    assert.ok(restore.compat.differences.some((d) => d.field === 'gameVersion'));
    assert.ok(restore.compat.differences.some((d) => d.field === 'core.type'));
    assert.ok(restore.compat.differences.some((d) => d.field === 'core.loader'));
    assert.ok(fs.existsSync(path.join(restore.sandboxDir, 'data', 'level.dat')));
    assert.equal(tree(path.join(restore.sandboxDir, 'data')).digest, baseline.digest, 'sandbox bytes differ from snapshot');
    assert.equal(tree(path.join(root, 'world')).digest, mutated.digest, 'sandbox confirmed changed live source');

    // Sandbox is done/isolated; no pre_restore snapshot and no production swap artifacts.
    const jobs = await httpJson(base, token, 'GET', `/api/v1/storage/instances/${inst.id}/restores`);
    assert.equal(jobs.status, 200);
    assert.equal(jobs.body.items.length, 1);
    assert.equal(jobs.body.items[0].mode, 'sandbox');
    assert.equal(jobs.body.items[0].state, 'done');
    const snapshots = await httpJson(base, token, 'GET', `/api/v1/instances/${inst.id}/backups`);
    assert.equal(snapshots.body.items.length, 1, 'sandbox must not create pre_restore snapshot');
    assert.equal(env.services.processManager.status(inst.id).running, true, 'test target changed running state');
  } finally {
    env.services.processManager.children.delete(inst.id);
  }
});
