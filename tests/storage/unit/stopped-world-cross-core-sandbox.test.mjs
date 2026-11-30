// Round61 fixture acceptance tests for the stopped-world cross-core sandbox helper.
// No real instances/user roots: fixture root is an explicit marked temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { stoppedWorldCrossCoreSandboxAcceptance } from '../acceptance/stopped-world-cross-core-sandbox.mjs';

test('marked fixture: stopped snapshot -> cross-core sandbox copy preserves live A and protected B', async () => {
  const root = fs.realpathSync(testDir('round61-cross-core'));
  fs.writeFileSync(path.join(root, '.round61-fixture'), 'owned fixture marker\n', { mode: 0o600 });
  const result = await stoppedWorldCrossCoreSandboxAcceptance({ fixtureRoot: root });
  assert.equal(result.schema, 'mc001.stopped-world-cross-core-sandbox-acceptance.v1');
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.coreType, 'fabric');
  assert.equal(result.snapshot.coreVersion, null);
  assert.equal(result.snapshot.checked, result.snapshot.files);
  assert.equal(result.sandboxDigest, result.baselineDigest);
  assert.equal(result.caveat.field, 'core.version');
  assert.equal(result.caveat.presentInPreflight, true);
  assert.equal(result.caveat.presentInSandboxCompat, true);
  assert.equal(result.crossCoreDifference, 'core.type');
  assert.equal(result.preRestoreSnapshotCreated, false);
  assert.deepEqual(result.runtimeRunning, { a: false, b: false });
  assert.equal(JSON.stringify(result).includes(root), false, 'evidence must not expose fixture absolute path');
  assert.equal(fs.existsSync(path.join(root, 'a', 'world', 'live-mutation.txt')), true, 'live A must keep mutation');
  assert.equal(fs.existsSync(path.join(root, 'b', 'protected-sentinel.txt')), true);
});

test('unmarked/direct root is refused (never treat real instance root as fixture)', async () => {
  const root = testDir('round61-unmarked');
  await assert.rejects(
    stoppedWorldCrossCoreSandboxAcceptance({ fixtureRoot: root }),
    /refusing possible real instance root/,
  );
  assert.equal(fs.existsSync(path.join(root, 'a')), false);
});
