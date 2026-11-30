// R4 Round31: exact deterministic sample cap (first/last, target=1 first),
// sample validation 1..10000, and symlink-safe data path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { buildManifest, writeManifest, verifySnapshotData } from '../../../backend/storage/manifest.js';
import { STORAGE_ERRORS } from '../../../backend/storage/errors.js';

async function fixture(name, count = 206) {
  const root = testDir(`verify-${name}`);
  const data = path.join(root, 'data');
  fs.mkdirSync(path.join(data, 'files'), { recursive: true });
  for (let i = 0; i < count; i += 1) {
    fs.writeFileSync(path.join(data, 'files', `${String(i).padStart(4, '0')}.bin`), `file-${i}\n`);
  }
  const manifest = await buildManifest(data);
  const written = await writeManifest(root, manifest);
  assert.equal(manifest.fileCount, count);
  return { root, data, count, manifest, written };
}

test('sample=20 on 206 files checks exactly 20, deterministic first/last', async () => {
  const f = await fixture('sample20');
  const ok = await verifySnapshotData(f.root, { sample: 20 });
  assert.equal(ok.ok, true);
  assert.equal(ok.checkedCount, 20);
  assert.equal(ok.sample, 20);
  // Mutating first/last must both be selected; checked hashes + mismatches total exact cap.
  fs.writeFileSync(path.join(f.data, 'files', '0000.bin'), 'BAD-0\n');
  fs.writeFileSync(path.join(f.data, 'files', '0205.bin'), 'BAD-5\n');
  const bad = await verifySnapshotData(f.root, { sample: 20 });
  assert.equal(bad.ok, false);
  assert.equal(bad.mismatches.length, 2);
  assert.deepEqual(new Set(bad.mismatches.map((m) => m.path)), new Set(['files/0000.bin', 'files/0205.bin']));
  assert.equal(bad.checkedCount + bad.mismatches.length + bad.missing.length, 20);
});

test('sample=1 decides first only; full sample covers all; >fileCount caps at fileCount', async () => {
  const f = await fixture('sample1');
  // Tampered last is not selected by sample=1; first is.
  fs.writeFileSync(path.join(f.data, 'files', '0205.bin'), 'BAD-LAST\n');
  const firstOnly = await verifySnapshotData(f.root, { sample: 1 });
  assert.equal(firstOnly.ok, true);
  assert.equal(firstOnly.checkedCount, 1);
  assert.equal(firstOnly.mismatches.length, 0);
  fs.writeFileSync(path.join(f.data, 'files', '0000.bin'), 'BAD-FIRST\n');
  const firstBad = await verifySnapshotData(f.root, { sample: 1 });
  assert.equal(firstBad.ok, false);
  assert.equal(firstBad.mismatches.length, 1);
  assert.equal(firstBad.mismatches[0].path, 'files/0000.bin');

  const all = await verifySnapshotData(f.root, { sample: 10000 });
  assert.equal(all.checkedCount + all.mismatches.length + all.missing.length, f.count);
  assert.equal(all.checkedCount, f.count - 2);
});

test('sample must be integer 1..10000 (null = full)', async () => {
  const f = await fixture('sample-invalid');
  for (const sample of [0, -1, 1.5, 10001, '20', true]) {
    await assert.rejects(
      verifySnapshotData(f.root, { sample }),
      (e) => e instanceof Error && e.code === 'STORAGE_CONFIG_INVALID',
      `sample=${String(sample)} must be rejected`,
    );
  }
  const full = await verifySnapshotData(f.root, { sample: null });
  assert.equal(full.checkedCount, f.count);
});

test('symlink data file or symlink ancestor fails verify without following target', async () => {
  const f = await fixture('symlink', 8);
  const outside = path.join(f.root, 'outside.txt');
  fs.writeFileSync(outside, 'outside-secret\n');
  const victim = path.join(f.data, 'files', '0003.bin');
  fs.rmSync(victim);
  fs.symlinkSync(outside, victim);
  const fileSymlink = await verifySnapshotData(f.root);
  assert.equal(fileSymlink.ok, false);
  assert.ok(fileSymlink.mismatches.some((m) => m.path === 'files/0003.bin' && m.reason === 'symlink'));

  // Symlink ancestor: replace a directory component with a symlink to outside dir.
  const f2 = await fixture('symlink-dir', 4);
  const outsideDir = path.join(f2.root, 'outside-dir');
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(outsideDir, '0001.bin'), 'file-1\n');
  fs.rmSync(path.join(f2.data, 'files'), { recursive: true, force: true });
  fs.symlinkSync(outsideDir, path.join(f2.data, 'files'));
  const dirSymlink = await verifySnapshotData(f2.root);
  assert.equal(dirSymlink.ok, false);
  assert.ok(dirSymlink.mismatches.every((m) => m.reason === 'symlink'));
});

test('empty snapshot and single-file sample return ok with exact attempted count', async () => {
  const empty = await fixture('empty', 0);
  const emptyRes = await verifySnapshotData(empty.root, { sample: 20 });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.checkedCount, 0);
  assert.equal(emptyRes.fileCount, 0);
  assert.deepEqual(emptyRes.mismatches, []);

  const one = await fixture('one', 1);
  const oneRes = await verifySnapshotData(one.root, { sample: 20 });
  assert.equal(oneRes.ok, true);
  assert.equal(oneRes.checkedCount, 1);
  assert.equal(oneRes.fileCount, 1);
  const first = await verifySnapshotData(one.root, { sample: 1 });
  assert.equal(first.checkedCount, 1);
});

test('symlink data root is rejected before reading', async () => {
  const f = await fixture('symlink-root', 4);
  const moved = path.join(f.root, 'real-data');
  fs.renameSync(f.data, moved);
  fs.symlinkSync(moved, f.data);
  const res = await verifySnapshotData(f.root);
  assert.equal(res.ok, false);
  assert.ok(res.mismatches.some((m) => m.reason === 'unsafe-data-root'));
  assert.equal(res.checkedCount, 0);
});
