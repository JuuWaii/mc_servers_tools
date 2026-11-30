// Round51 follow-up: same game/core Fabric loaderVersion change must be rejected
// by the async production route's preflight (even with confirm), with no operation
// or live-world write. Synthetic temp world only; no game.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { bootTestBackend, startApp, closeApp, httpJson, pollOperation } from './http-boot.mjs';
import { makeWorld } from '../lib/fixtures.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
function digest(root) {
  const rows = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) walk(abs);
      else rows.push([rel, fs.statSync(abs).size, sha(fs.readFileSync(abs))]);
    }
  })(root);
  return sha(JSON.stringify(rows));
}

test('same game/core Fabric loaderVersion change: async production confirm is rejected with no op/write', async (t) => {
  const env = bootTestBackend('restore-loader-version-hard-reject');
  t.after(() => closeApp(env));
  const inst = env.instanceService.create({
    name: 'Fabric Loader Version', mcVersion: '1.21.4', core: 'fabric', loader: 'fabric', loaderVersion: '0.16.10',
  });
  const root = inst.isolation.rootDir;
  fs.writeFileSync(path.join(root, 'server.properties'), 'level-name=world\n');
  makeWorld(path.join(root, 'world'), { regionCount: 3, regionMiB: 1, dimRegionCount: 1, playerdataCount: 2 });
  const { base, token } = await startApp(env);

  const create = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups`, { kind: 'manual', clone: false, reusePreviousManifest: false });
  assert.equal(create.status, 202);
  assert.equal((await pollOperation(base, token, create.body.operation.id)).state, 'succeeded');
  const list = await httpJson(base, token, 'GET', `/api/v1/instances/${inst.id}/backups`);
  const snapshotId = list.body.items[0].id;
  const baseline = digest(path.join(root, 'world'));

  // Route must reject unknown/misspelled modes exactly; no operation/job/write.
  const badMode = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups/${snapshotId}/restore`, { mode: 'test' });
  assert.equal(badMode.status, 400, JSON.stringify(badMode.body));
  assert.equal(badMode.body?.error?.code, 'BAD_REQUEST');
  const noJobsYet = await httpJson(base, token, 'GET', `/api/v1/storage/instances/${inst.id}/restores`);
  assert.equal(noJobsYet.body.items.length, 0, 'unknown mode created a restore job');
  assert.equal(digest(path.join(root, 'world')), baseline, 'unknown mode changed live world');

  // Same game/core; only the bound Fabric loader version changes.
  env.instances.db.prepare('UPDATE instance SET loader_version=? WHERE id=?').run('0.16.11', inst.id);

  const res = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups/${snapshotId}/restore`, {
    mode: 'production', confirmVersionChange: true,
  });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body?.error?.code, 'STORAGE_RESTORE_VERSION_INCOMPATIBLE');
  assert.ok(res.body?.error?.details?.differences?.some((d) => d.field === 'core.loaderVersion'));
  assert.equal(res.body?.error?.details?.productionConfirmationRejected, true);

  const jobs = await httpJson(base, token, 'GET', `/api/v1/storage/instances/${inst.id}/restores`);
  assert.equal(jobs.status, 200);
  assert.equal(jobs.body.items.length, 0, 'preflight rejection must not create a restore job');
  assert.equal(digest(path.join(root, 'world')), baseline, 'live world changed despite rejection');
  const snapshots = await httpJson(base, token, 'GET', `/api/v1/instances/${inst.id}/backups`);
  assert.equal(snapshots.body.items.length, 1, 'rejection created pre_restore snapshot');
});
