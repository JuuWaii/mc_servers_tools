// Round61 R4/R11 test-only acceptance helper.
//
// Creates an explicitly-marked fixture root with A (snapshot source) and B
// (protected peer), uses production SnapshotService/RestoreService with a fake
// runtime and in-memory repo, and proves:
//   stopped snapshot -> cross-core sandbox restore (confirm) -> isolated copy.
// It NEVER accepts real user instance roots: caller must create a fixture root
// containing the .round61-fixture marker; A/B are derived children only.
// No game, no EULA, no network, no production routes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createStorageService } from '../../../backend/storage/index.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';
import { fakeRuntime } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';

const MARKER = '.round61-fixture';
const sha = (b) => createHash('sha256').update(b).digest('hex');
function tree(root) {
  const rows = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) rows.push([rel, fs.statSync(abs).size, sha(fs.readFileSync(abs))]);
      else throw new Error(`unexpected entry ${abs}`);
    }
  })(root);
  return { rows, digest: sha(JSON.stringify(rows)), fileCount: rows.length };
}
function instance(id, root, core) {
  return {
    id, name: `Round61 ${id}`, rootDir: root, mcVersion: '1.21.4', core,
    javaBinding: { runtimeId: 'java-21-test', vendor: 'test', build: '21', arch: 'arm64', verified: true },
    javaBindingId: 'java-21-test', state: 'stopped', createdAtMs: Date.now(),
  };
}
function assertFixtureRoot(fixtureRoot) {
  if (typeof fixtureRoot !== 'string' || !path.isAbsolute(fixtureRoot)) throw new Error('fixtureRoot must be absolute');
  const real = fs.realpathSync(fixtureRoot);
  if (real !== fixtureRoot) throw new Error('fixtureRoot must be canonical (no symlink)');
  // Require an otherwise empty owned scratch root, not an existing manager tree.
  const entries = fs.readdirSync(real);
  if (entries.length !== 1 || entries[0] !== MARKER || !fs.lstatSync(path.join(real, MARKER)).isFile()) {
    throw new Error(`fixtureRoot must contain only ${MARKER}; refusing possible real instance root`);
  }
  return real;
}

/**
 * @param {{fixtureRoot: string}} opts
 * @returns {Promise<object>} minimal acceptance evidence (no absolute paths).
 */
export async function stoppedWorldCrossCoreSandboxAcceptance({ fixtureRoot } = {}) {
  const root = assertFixtureRoot(fixtureRoot);
  const aRoot = path.join(root, 'a');
  const bRoot = path.join(root, 'b');
  for (const dir of [aRoot, bRoot]) {
    if (fs.existsSync(dir)) throw new Error('fixture A/B must not pre-exist; use a fresh marked fixture root');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const a = instance('a', aRoot, { type: 'fabric', version: null, loader: 'fabric', loaderVersion: '0.16.10' });
  const b = instance('b', bRoot, { type: 'paper', version: '1.21.4-232', loader: null, loaderVersion: null });
  makeWorld(path.join(aRoot, 'world'), { levelName: 'Round61 A', regionCount: 4, regionMiB: 1, dimRegionCount: 1, playerdataCount: 3 });
  fs.writeFileSync(path.join(aRoot, 'server.properties'), 'level-name=world\n', { mode: 0o600 });
  makeWorld(path.join(bRoot, 'world'), { levelName: 'Round61 B protected', regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  fs.writeFileSync(path.join(bRoot, 'protected-sentinel.txt'), 'B must not change\n', { mode: 0o600 });

  const runtime = fakeRuntime([a, b], { running: false, adapter: null });
  const service = createStorageService({ repo: new InMemoryStorageRepository(), runtime, events: null });
  const bBefore = tree(bRoot);

  // Step 1: stopped snapshot of A. A.core.version is intentionally missing:
  // snapshot core identity must remain null and preflight must expose the caveat.
  const snapshot = await service.createSnapshot(a.id, { kind: 'manual', mode: 'stopped', clone: false, reusePreviousManifest: false });
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.core.type, 'fabric');
  assert.equal(snapshot.core.version, null, 'fixture must exercise missing core.version');
  const verified = await service.verifySnapshot(a.id, snapshot.id, { sample: null });
  assert.equal(verified.ok, true);
  assert.equal(verified.checkedCount, verified.fileCount);
  const baseline = tree(path.join(aRoot, 'world'));

  const sameCore = await service.preflightRestore(a.id, { snapshotId: snapshot.id, mode: 'production' });
  assert.equal(sameCore.compat.compatible, true);
  assert.ok(sameCore.compat.warnings.some((w) => w.field === 'core.version' && w.kind === 'missing-provenance' && w.caveat === true));

  // Step 2: mutate only A's live world, then change only its current core identity
  // to a different known core (cross-core). B is untouched throughout.
  fs.writeFileSync(path.join(aRoot, 'world', 'live-mutation.txt'), 'only live A after snapshot\n', { mode: 0o600 });
  const liveAfterMutation = tree(path.join(aRoot, 'world'));
  a.core = { type: 'paper', version: null, loader: null, loaderVersion: null };

  const sandbox = await service.restore(a.id, { snapshotId: snapshot.id, mode: 'sandbox', confirmVersionChange: true });
  assert.equal(sandbox.job.mode, 'sandbox');
  assert.equal(sandbox.job.state, 'done');
  assert.ok(sandbox.compat.differences.some((d) => d.field === 'core.type'));
  assert.ok(sandbox.compat.warnings.some((w) => w.field === 'core.version' && w.kind === 'missing-provenance' && w.caveat === true));
  const sandboxRoot = path.resolve(sandbox.sandboxDir);
  const sandboxAllowed = path.join(aRoot, '.mc-tools', 'sandbox');
  assert.ok(sandboxRoot === sandboxAllowed || sandboxRoot.startsWith(`${sandboxAllowed}${path.sep}`), 'sandbox dir must stay under A-owned sandbox');
  assert.equal(tree(path.join(sandboxRoot, 'data')).digest, baseline.digest, 'sandbox copy must equal stopped snapshot bytes');

  // Isolation invariants: live A unchanged, protected B unchanged, no pre_restore.
  assert.equal(tree(path.join(aRoot, 'world')).digest, liveAfterMutation.digest, 'sandbox restore changed live A');
  assert.deepEqual(tree(bRoot), bBefore, 'sandbox restore changed protected B');
  assert.equal(service.listSnapshots(a.id).items.length, 1, 'sandbox must not create pre_restore snapshot');
  const jobs = service.listRestoreJobs(a.id).items;
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].mode, 'sandbox');
  assert.equal(jobs[0].state, 'done');
  assert.equal(runtime.isRunning(a.id), false);
  assert.equal(runtime.isRunning(b.id), false);

  return Object.freeze({
    schema: 'mc001.stopped-world-cross-core-sandbox-acceptance.v1',
    ok: true,
    marker: MARKER,
    snapshot: { id: snapshot.id, coreType: snapshot.core.type, coreVersion: snapshot.core.version, checked: verified.checkedCount, files: verified.fileCount },
    baselineDigest: baseline.digest,
    sandboxDigest: tree(path.join(sandboxRoot, 'data')).digest,
    liveDigest: tree(path.join(aRoot, 'world')).digest,
    protectedDigest: bBefore.digest,
    caveat: { field: 'core.version', kind: 'missing-provenance', presentInPreflight: true, presentInSandboxCompat: true },
    crossCoreDifference: 'core.type',
    sandboxJob: { mode: jobs[0].mode, state: jobs[0].state },
    preRestoreSnapshotCreated: false,
    runtimeRunning: { a: runtime.isRunning(a.id), b: runtime.isRunning(b.id) },
  });
}
