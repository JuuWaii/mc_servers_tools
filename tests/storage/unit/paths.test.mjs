import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import {
  assertSafeRelPath,
  resolveInstancePath,
  assertSnapshotId,
  checkQuota,
  sameVolume,
  instanceLayout,
  ensureLayout,
  snapshotDir,
} from '../../../backend/storage/paths.js';
import { STORAGE_ERRORS } from '../../../backend/storage/errors.js';

test('assertSafeRelPath 拒绝绝对路径/../NUL/空', () => {
  assert.equal(assertSafeRelPath('world/region/r.0.0.mca'), 'world/region/r.0.0.mca');
  for (const bad of ['', '/etc/passwd', 'world/../../x', 'a\u0000b']) {
    assert.throws(() => assertSafeRelPath(bad), (e) => e.code === 'PATH_ESCAPE', `should reject ${JSON.stringify(bad)}`);
  }
});

test('resolveInstancePath 拒绝 symlink 越界但允许实例内路径', () => {
  const root = testDir('paths');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.mkdirSync(path.join(root, 'inst'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'inst', 'escape'));
  assert.equal(resolveInstancePath(path.join(root, 'inst'), 'data/x'), path.join(path.join(root, 'inst'), 'data/x'));
  assert.throws(() => resolveInstancePath(path.join(root, 'inst'), 'escape/secret.txt'), (e) => e.code === 'PATH_ESCAPE');
});

test('snapshot id 必须是 UUID 形状', () => {
  assert.equal(assertSnapshotId('0123abcd-1111-2222-3333-444455556666'), '0123abcd-1111-2222-3333-444455556666');
  for (const bad of ['../x', 'snap-1', '', '/abs']) assert.throws(() => assertSnapshotId(bad), (e) => e.code === 'STORAGE_INVALID_SNAPSHOT');
});

test('配额预检：可用空间不足时拒绝并给出 shortfall', () => {
  const dir = testDir('quota');
  const statfs = () => ({ bsize: 4096, bavail: Math.floor((100 * 1024 * 1024) / 4096) });
  const ok = checkQuota(dir, 10 * 1024 * 1024, { marginBytes: 10 * 1024 * 1024, statfsSync: statfs });
  assert.equal(ok.ok, true);
  const bad = checkQuota(dir, 200 * 1024 * 1024, { marginBytes: 10 * 1024 * 1024, statfsSync: statfs });
  assert.equal(bad.ok, false);
  assert.ok(bad.shortfall > 0);
});

test('布局与同卷判断', () => {
  const root = testDir('layout');
  fs.mkdirSync(root, { recursive: true });
  const layout = instanceLayout(root);
  ensureLayout(layout);
  for (const dir of [layout.base, layout.locks, layout.manifests, layout.backups, layout.sandbox]) assert.ok(fs.existsSync(dir));
  assert.equal(snapshotDir(layout, '0123abcd-1111-2222-3333-444455556666').startsWith(layout.backups), true);
  assert.equal(sameVolume(root, path.join(root, 'x')), true);
  assert.throws(() => snapshotDir(layout, '../evil'), (e) => e.code === 'STORAGE_INVALID_SNAPSHOT');
});

test('错误类型是 ApiError 且 code 前缀 STORAGE_', () => {
  const err = STORAGE_ERRORS.QUOTA_EXCEEDED({ avail: 1, required: 2 });
  assert.equal(err.code, 'STORAGE_INSUFFICIENT_SPACE');
  assert.equal(err.status, 507);
});
