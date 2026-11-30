// 集成测试：跨卷路径（用项目内临时 APFS dmg，不碰用户网络卷/外接盘）。
// 验证：clone 只在同卷（跨卷明确 fallback）、rename 跨卷 EXDEV、portable copy 可用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { testDir } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { copyTreePortable, cloneTreeViaCp } from '../../../backend/storage/copy.js';

function run(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout: 120000 });
}

test('跨卷：clone 拒绝、copy fallback 可用、rename EXDEV', async (t) => {
  const which = run('sh', ['-c', 'command -v hdiutil']);
  if (which.status !== 0) return t.skip('hdiutil 不可用');
  const root = testDir('crossvol');
  const world = path.join(root, 'world');
  makeWorld(world, { regionCount: 4, regionMiB: 1, dimRegionCount: 0, playerdataCount: 4 });
  const dmg = path.join(root, 'probe.dmg');
  const vol = `/Volumes/MCStorageUnit${process.pid}`;
  const created = run('hdiutil', ['create', '-size', '64m', '-fs', 'APFS', '-volname', path.basename(vol), '-quiet', dmg]);
  if (created.status !== 0) return t.skip(`hdiutil create 失败：${created.stderr?.slice(0, 120)}`);
  const attached = run('hdiutil', ['attach', '-nobrowse', '-quiet', dmg]);
  if (attached.status !== 0) return t.skip(`hdiutil attach 失败：${attached.stderr?.slice(0, 120)}`);
  try {
    const mounted = fs.existsSync(vol);
    if (!mounted) return t.skip(`临时卷未出现在 ${vol}`);
    const cloneTarget = path.join(vol, 'cloned');
    const clone = await cloneTreeViaCp(world, cloneTarget, { cpPath: '/bin/cp' });
    assert.equal(clone.ok, false);
    assert.equal(clone.reason, 'cross-volume');

    const copyTarget = path.join(vol, 'copied');
    const copied = await copyTreePortable(world, copyTarget, {});
    assert.ok(copied.fileCount > 0);

    const renameSrc = path.join(root, 'rename-src.bin');
    fs.writeFileSync(renameSrc, 'x');
    assert.throws(
      () => fs.renameSync(renameSrc, path.join(vol, 'rename-dst.bin')),
      (e) => e.code === 'EXDEV',
    );
  } finally {
    try {
      run('hdiutil', ['detach', '-quiet', vol]);
    } catch {
      /* 忽略 */
    }
    fs.rmSync(dmg, { force: true });
  }
});
