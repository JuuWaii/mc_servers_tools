// Round48 narrow fixture tests for the test-only quiesced snapshot observer.
// No game: fake SnapshotService + actual-shaped adapter; source world is temp.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { testDir } from '../helpers.mjs';
import { observeQuiescedSnapshot } from '../acceptance/observe-quiesced-snapshot.mjs';
import { snapshotDir } from '../../../backend/storage/paths.js';

const INSTANCE = '01a1ec6b-d539-70e4-bff5-84f240601266';
const SNAP = '01a1ec6b-d539-70e4-bff5-84f240601268';
const sha = (b) => createHash('sha256').update(b).digest('hex');

function makeWorld(emptyRegion = false) {
  const root = testDir('round48-observe');
  const world = path.join(root, 'world');
  fs.mkdirSync(path.join(world, 'region'), { recursive: true });
  fs.writeFileSync(path.join(world, 'level.dat'), 'level-data');
  fs.writeFileSync(path.join(world, 'region/r.0.0.mca'), emptyRegion ? '' : 'region-data');
  return { root, world };
}
function tree(root) {
  const rows = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) walk(abs);
      else rows.push([rel, fs.statSync(abs).size, sha(fs.readFileSync(abs))]);
    }
  })(root);
  return rows;
}
function fakeService(world, { mutateAfterQuiesce = null, mutateSnapshot = false, verifyOk = true, identitySequence = null } = {}) {
  const layout = { backups: path.join(world, '..', 'backups') };
  fs.mkdirSync(layout.backups, { recursive: true });
  const calls = [];
  let identityCalls = 0;
  const identities = identitySequence ?? [{ pid: 4242, startText: 'start-1' }];
  const readIdentity = async () => identities[Math.min(identityCalls++, identities.length - 1)];
  const original = {
    capability: () => 'hot',
    quiesce: async () => { calls.push('quiesce'); return { evidence: 'fixture Saved the game' }; },
    release: async () => { calls.push('release'); },
  };
  const runtime = { adapterFor: () => original };
  const service = {
    runtime,
    layoutFor: () => ({ layout }),
    async createSnapshot(id, options) {
      assert.equal(id, INSTANCE);
      assert.equal(options.mode, 'hot');
      assert.equal(options.clone, false);
      assert.equal(options.reusePreviousManifest, false);
      const adapter = runtime.adapterFor(id);
      await adapter.quiesce();
      const snapData = path.join(snapshotDir(layout, SNAP), 'data');
      fs.cpSync(world, snapData, { recursive: true });
      if (mutateAfterQuiesce) mutateAfterQuiesce(world);
      if (mutateSnapshot) fs.writeFileSync(path.join(snapData, 'level.dat'), 'corrupted');
      await adapter.release();
      return { id: SNAP, consistency: 'quiesced', manifest: { manifestHash: sha(JSON.stringify(tree(snapData))) } };
    },
    async verifySnapshot(id, sid, opts) {
      assert.equal(id, INSTANCE);
      assert.equal(sid, SNAP);
      assert.deepEqual(opts, { sample: null });
      return {
        ok: verifyOk, checkedCount: verifyOk ? tree(world).length : 1, fileCount: tree(world).length,
        manifestShaMatch: true, manifestHashMatch: true, consistency: 'quiesced', manifestHash: sha('manifest'),
      };
    },
  };
  return { service, calls, readIdentity, originalAdapter: original };
}

test('stable quiesced source + equal snapshot is observed but never auto accepted', async () => {
  const { world } = makeWorld();
  const f = fakeService(world);
  const observation = await observeQuiescedSnapshot({
    service: f.service, instanceId: INSTANCE, worldRoot: world, readIdentity: f.readIdentity,
    sampleIntervalMs: 20, maxSamples: 8,
  });
  assert.equal(observation.schema, 'mc001.quiesced-snapshot-observation.v1');
  assert.equal(observation.status, 'observed-stable');
  assert.equal(observation.classification, 'stable-source-equal');
  assert.equal(observation.hotAccepted, false);
  assert.equal(observation.restoreAccepted, false);
  assert.equal(observation.quiesced.prePostEqual, true);
  assert.equal(observation.comparison.snapshotVsPreEqual, true);
  assert.equal(observation.snapshot.verifyOk, true);
  assert.ok(observation.quiesced.sampleCount >= 1);
  assert.deepEqual(f.calls, ['quiesce', 'release']);
  // Adapter factory restored after the single scoped operation.
  assert.equal(f.service.runtime.adapterFor(), f.originalAdapter);
  assert.equal(JSON.stringify(observation).includes(world), false);
});

test('source changing while save-off is held => source-changed-while-quiesced rejected', async () => {
  const { world } = makeWorld();
  const f = fakeService(world, { mutateAfterQuiesce: (w) => fs.writeFileSync(path.join(w, 'level.dat'), 'changed-after-quiesce') });
  const observation = await observeQuiescedSnapshot({
    service: f.service, instanceId: INSTANCE, worldRoot: world, readIdentity: f.readIdentity, sampleIntervalMs: 20,
  });
  assert.equal(observation.status, 'observed-rejected');
  assert.equal(observation.classification, 'source-changed-while-quiesced');
  assert.equal(observation.quiesced.prePostEqual, false);
  assert.equal(observation.hotAccepted, false);
  assert.equal(observation.restoreAccepted, false);
});

test('zero-length region already in quiesced source => source-empty-regions rejected', async () => {
  const { world } = makeWorld(true);
  const f = fakeService(world);
  const observation = await observeQuiescedSnapshot({
    service: f.service, instanceId: INSTANCE, worldRoot: world, readIdentity: f.readIdentity, sampleIntervalMs: 20,
  });
  assert.equal(observation.status, 'observed-rejected');
  assert.equal(observation.classification, 'source-empty-regions');
  assert.deepEqual(observation.comparison.preEmptyRegions, ['region/r.0.0.mca']);
  assert.deepEqual(observation.comparison.snapshotEmptyRegions, ['region/r.0.0.mca']);
  assert.equal(observation.hotAccepted, false);
});

test('stable source but snapshot bytes differ => copy-mismatch rejected', async () => {
  const { world } = makeWorld();
  const f = fakeService(world, { mutateSnapshot: true });
  const observation = await observeQuiescedSnapshot({
    service: f.service, instanceId: INSTANCE, worldRoot: world, readIdentity: f.readIdentity, sampleIntervalMs: 20,
  });
  assert.equal(observation.status, 'observed-rejected');
  assert.equal(observation.classification, 'copy-mismatch');
  assert.equal(observation.comparison.snapshotVsPreEqual, false);
  assert.equal(observation.hotAccepted, false);
});

test('snapshot full verify failure is rejected', async () => {
  const { world } = makeWorld();
  const f = fakeService(world, { verifyOk: false });
  const observation = await observeQuiescedSnapshot({
    service: f.service, instanceId: INSTANCE, worldRoot: world, readIdentity: f.readIdentity, sampleIntervalMs: 20,
  });
  assert.equal(observation.status, 'observed-rejected');
  assert.equal(observation.classification, 'snapshot-verify-failed');
  assert.equal(observation.hotAccepted, false);
});

test('identity change during quiesce throws and restores adapter factory', async () => {
  const { world } = makeWorld();
  const f = fakeService(world, { identitySequence: [{ pid: 4242, startText: 'start-1' }, { pid: 9999, startText: 'start-2' }] });
  await assert.rejects(
    observeQuiescedSnapshot({ service: f.service, instanceId: INSTANCE, worldRoot: world, readIdentity: f.readIdentity, sampleIntervalMs: 20 }),
    (e) => e.code === 'QUIESCED_OBSERVE_IDENTITY_CHANGED',
  );
  assert.equal(f.service.runtime.adapterFor(), f.originalAdapter);
});

test('identity change during copy => rejected identity-changed, no auto acceptance', async () => {
  const { world } = makeWorld();
  const f = fakeService(world, {
    identitySequence: [
      { pid: 4242, startText: 'start-1' },
      { pid: 4242, startText: 'start-1' },
      { pid: 9999, startText: 'start-2' },
      { pid: 9999, startText: 'start-2' },
    ],
  });
  const observation = await observeQuiescedSnapshot({
    service: f.service, instanceId: INSTANCE, worldRoot: world, readIdentity: f.readIdentity, sampleIntervalMs: 20,
  });
  assert.equal(observation.status, 'observed-rejected');
  assert.equal(observation.classification, 'identity-changed');
  assert.equal(observation.identity.stable, false);
  assert.equal(observation.hotAccepted, false);
  assert.equal(observation.restoreAccepted, false);
});
