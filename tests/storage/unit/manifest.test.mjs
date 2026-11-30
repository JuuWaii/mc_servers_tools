import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { buildManifest, writeManifest, readManifest, verifySnapshotData, canonicalManifestHash } from '../../../backend/storage/manifest.js';
import { copyTreePortable } from '../../../backend/storage/copy.js';

test('manifest：构建/写入/读取/校验一致，篡改可检出', async () => {
  const root = testDir('manifest');
  const world = path.join(root, 'world');
  makeWorld(world, { regionCount: 3, regionMiB: 1, dimRegionCount: 1, playerdataCount: 4 });
  const manifest = await buildManifest(world);
  assert.ok(manifest.fileCount > 5);
  assert.match(manifest.manifestHash, /^[0-9a-f]{64}$/);

  const snap = path.join(root, 'snap');
  const written = await writeManifest(snap, manifest);
  const read = await readManifest(snap);
  assert.equal(read.manifestHash, manifest.manifestHash);
  assert.equal(read.compressedSha256, written.sha256);
  assert.equal(read.fileCount, manifest.fileCount);
  assert.equal(canonicalManifestHash(read.fileEntries), manifest.manifestHash);

  const copied = await copyTreePortable(world, path.join(snap, 'data'));
  assert.equal(canonicalManifestHash(copied.files), manifest.manifestHash);
  const ok = await verifySnapshotData(snap);
  assert.equal(ok.ok, true);
  assert.equal(ok.fileCount, manifest.fileCount);

  // 篡改一个数据文件 → 校验失败
  const victim = path.join(snap, 'data', 'region', 'r.0.0.mca');
  const fd = fs.openSync(victim, 'r+');
  fs.writeSync(fd, Buffer.from([1, 2, 3, 4]), 0, 4, 0);
  fs.closeSync(fd);
  const bad = await verifySnapshotData(snap);
  assert.equal(bad.ok, false);
  assert.equal(bad.mismatches.length, 1);

  // 删除一个文件 → missing
  fs.rmSync(victim);
  const missing = await verifySnapshotData(snap);
  assert.equal(missing.ok, false);
  assert.equal(missing.missing.length, 1);
});

test('manifest 增量：未变化文件复用 hash，改动文件重算', async () => {
  const root = testDir('manifest-inc');
  const world = path.join(root, 'world');
  makeWorld(world, { regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  const first = await buildManifest(world);
  const reuse = { files: new Map(first.fileEntries.map((e) => [e.path, { size: e.size, mtimeNs: e.mtimeNs, ino: e.ino, sha256: e.sha256 }])) };
  const second = await buildManifest(world, { reuse });
  assert.equal(second.hashedCount, 0);
  assert.equal(second.reusedCount, first.fileCount);
  assert.equal(second.manifestHash, first.manifestHash);

  const target = path.join(world, 'region', 'r.0.0.mca');
  const fd = fs.openSync(target, 'r+');
  fs.writeSync(fd, Buffer.from([9, 9, 9]), 0, 3, 0);
  fs.closeSync(fd);
  const third = await buildManifest(world, { reuse });
  assert.equal(third.hashedCount, 1);
  assert.notEqual(third.manifestHash, first.manifestHash);
});
