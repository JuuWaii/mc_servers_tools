// Round46 narrow tests for verified frozen-world copy. Synthetic temp fixture only;
// no game and the frozen Round45 source is never modified.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { testDir } from '../helpers.mjs';
import { copyVerifiedStoppedWorld, VERIFIED_WORLD_COPY_SCHEMA } from '../acceptance/copy-verified-stopped-world.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const INSTANCE = '01a1ec6b-d539-70e4-bff5-84f240601266';
const WORLD = '01a1ec6b-d539-70e4-bff5-84f240601267';
const SNAP = '01a1ec6b-d539-70e4-bff5-84f240601268';

function makeFixture(name, { files = { 'level.dat': 'level', 'region/r.0.0.mca': 'region', 'data/raids.dat': 'raids' } } = {}) {
  const root = testDir(name);
  const world = path.join(root, 'world');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(world, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o755 });
    fs.writeFileSync(abs, content);
    fs.chmodSync(abs, 0o400);
  }
  const entries = Object.entries(files)
    .map(([rel, content]) => [rel, Buffer.byteLength(content), sha(Buffer.from(content))])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const tree = sha(JSON.stringify(entries));
  const lineage = {
    core: 'vanilla', mcVersion: '1.20.4', snapshotId: SNAP,
    proof: {
      schema: 'mc001.stopped-world-proof.v1', status: 'verified', instanceId: INSTANCE, snapshotId: SNAP, worldId: WORLD,
      manifestHash: 'a'.repeat(64), fileCount: entries.length, totalBytes: entries.reduce((s, e) => s + e[1], 0),
      consistency: 'stopped', verifiedAtMs: 1795261348383, digest: 'b'.repeat(64),
    },
    tree: { files: entries.length, sha256: tree },
    entries,
  };
  const lineagePath = path.join(root, 'lineage.json');
  fs.writeFileSync(lineagePath, JSON.stringify(lineage, null, 2) + '\n');
  fs.chmodSync(lineagePath, 0o400);
  return { root, world, lineagePath, lineage, entries, tree };
}
function treeOf(root) {
  const out = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) out.push([rel, fs.statSync(abs).size, sha(fs.readFileSync(abs))]);
      else throw new Error(`unexpected ${abs}`);
    }
  }
  walk(root);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
function candidatePath(name) { return path.join(testDir(name), 'candidate'); }
function statSnapshot(root) {
  const out = {};
  for (const [rel] of treeOf(root)) out[rel] = fs.statSync(path.join(root, rel));
  return out;
}

test('success: copy equals lineage, source remains read-only/unchanged, no absolute proof fields', async () => {
  const f = makeFixture('round46-copy');
  const candidate = candidatePath('round46-copy-candidate');
  const before = statSnapshot(f.world);
  const proof = await copyVerifiedStoppedWorld({
    lineagePath: f.lineagePath,
    sourceWorldPath: f.world,
    candidateRoot: candidate,
    expectedLineageSha256: sha(fs.readFileSync(f.lineagePath)),
  });
  assert.equal(proof.schema, VERIFIED_WORLD_COPY_SCHEMA);
  assert.equal(proof.status, 'copied');
  assert.equal(proof.snapshotId, SNAP);
  assert.equal(proof.worldId, WORLD);
  assert.equal(proof.fileCount, f.entries.length);
  assert.equal(proof.totalBytes, f.lineage.proof.totalBytes);
  assert.equal(proof.sourceTreeSha256, f.tree);
  assert.equal(proof.destinationTreeSha256, f.tree);
  assert.equal(proof.perFileDigest, f.tree);
  assert.equal(proof.sourceReadOnly, true);
  assert.equal(proof.sourceUnchanged, true);
  assert.equal(proof.destinationEqual, true);
  assert.deepEqual(treeOf(candidate), f.entries);
  for (const [rel] of f.entries) {
    assert.equal(fs.statSync(path.join(candidate, rel)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(f.world, rel)).mode & 0o777, 0o400);
  }
  assert.deepEqual(treeOf(f.world), f.entries, 'source content/tree changed');
  for (const [rel, st] of Object.entries(before)) {
    const now = fs.statSync(path.join(f.world, rel));
    assert.equal(now.size, st.size);
    assert.equal(now.mode, st.mode);
    assert.ok(now.mtimeMs >= st.mtimeMs);
  }
  assert.equal(JSON.stringify(proof).includes('/'), false);
});

test('candidate root must not already exist', async () => {
  const f = makeFixture('round46-existing');
  const candidate = candidatePath('round46-existing-candidate');
  fs.mkdirSync(candidate);
  await assert.rejects(
    copyVerifiedStoppedWorld({ lineagePath: f.lineagePath, sourceWorldPath: f.world, candidateRoot: candidate }),
    (e) => e.code === 'WORLD_COPY_CANDIDATE_EXISTS',
  );
});

test('source symlink/hardlink is rejected without writing candidate', async () => {
  const f = makeFixture('round46-links');
  const outside = path.join(f.root, 'outside.txt');
  fs.writeFileSync(outside, 'outside');
  fs.symlinkSync(outside, path.join(f.world, 'link.txt'));
  await assert.rejects(
    copyVerifiedStoppedWorld({ lineagePath: f.lineagePath, sourceWorldPath: f.world, candidateRoot: candidatePath('round46-symlink-candidate') }),
    (e) => e.code === 'WORLD_COPY_SYMLINK',
  );
  assert.equal(fs.existsSync(candidatePath('round46-symlink-candidate')), false);

  const f2 = makeFixture('round46-hardlink');
  fs.linkSync(path.join(f2.world, 'level.dat'), path.join(f2.world, 'level-hardlink.dat'));
  await assert.rejects(
    copyVerifiedStoppedWorld({ lineagePath: f2.lineagePath, sourceWorldPath: f2.world, candidateRoot: candidatePath('round46-hardlink-candidate') }),
    (e) => e.code === 'WORLD_COPY_HARDLINK',
  );
  assert.equal(fs.existsSync(candidatePath('round46-hardlink-candidate')), false);
});

test('source must be lineage-adjacent and caps fail closed', async () => {
  const f = makeFixture('round46-assoc');
  const other = path.join(f.root, 'other-world');
  fs.cpSync(f.world, other, { recursive: true });
  await assert.rejects(
    copyVerifiedStoppedWorld({ lineagePath: f.lineagePath, sourceWorldPath: other, candidateRoot: candidatePath('round46-other-candidate') }),
    (e) => e.code === 'WORLD_COPY_SOURCE_LINEAGE_MISMATCH',
  );
  await assert.rejects(
    copyVerifiedStoppedWorld({
      lineagePath: f.lineagePath, sourceWorldPath: f.world, candidateRoot: candidatePath('round46-cap-candidate'),
      caps: { maxFiles: 1 },
    }),
    (e) => e.code === 'WORLD_COPY_LINEAGE_ENTRIES' || e.code === 'WORLD_COPY_FILE_CAP',
  );
});

test('lineage pin mismatch is rejected before candidate creation', async () => {
  const f = makeFixture('round46-pin');
  await assert.rejects(
    copyVerifiedStoppedWorld({
      lineagePath: f.lineagePath, sourceWorldPath: f.world, candidateRoot: candidatePath('round46-pin-candidate'),
      expectedLineageSha256: '0'.repeat(64),
    }),
    (e) => e.code === 'WORLD_COPY_LINEAGE_PIN_MISMATCH',
  );
  assert.equal(fs.existsSync(candidatePath('round46-pin-candidate')), false);
});
