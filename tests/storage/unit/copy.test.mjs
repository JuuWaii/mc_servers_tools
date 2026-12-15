import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { copyFileStreaming, copyTreePortable, cloneTreeViaCp, scanTree } from '../../../backend/storage/copy.js';
import { buildManifest, canonicalManifestHash } from '../../../backend/storage/manifest.js';

test('大文件多次背压不累积监听器，单次复制产出正确的字节数和摘要', async (t) => {
  const root = testDir('copy-large');
  const src = path.join(root, 'region.mca');
  const dst = path.join(root, 'copy.mca');
  const data = Buffer.alloc(32 * 128 * 1024 + 7, 0x71);
  fs.writeFileSync(src, data);
  const warnings = [];
  const capture = (warning) => {
    if (warning.name === 'MaxListenersExceededWarning' && warning.emitter instanceof fs.WriteStream) warnings.push(warning.message);
  };
  process.on('warning', capture);
  t.after(() => process.off('warning', capture));
  const result = await copyFileStreaming(src, dst, { chunkBytes: 128 * 1024, signal: null });
  assert.deepEqual(result, { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  assert.ok(fs.readFileSync(dst).equals(data));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(warnings, []);
});

test('复制打开目标失败保留同名原件，源文件消失只清理自己的空文件', async () => {
  const root = testDir('copy-collision');
  const src = path.join(root, 'source');
  const dst = path.join(root, 'existing');
  fs.writeFileSync(src, 'new');
  fs.writeFileSync(dst, 'original');
  await assert.rejects(copyFileStreaming(src, dst), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(dst, 'utf8'), 'original');
  fs.unlinkSync(src);
  const partial = path.join(root, 'incomplete');
  await assert.rejects(copyFileStreaming(src, partial), { code: 'ENOENT' });
  assert.equal(fs.existsSync(partial), false);
});

test('读到一部分再中止，统一返回取消并释放目标', async (t) => {
  const root = testDir('copy-midway');
  const src = path.join(root, 'source');
  const dst = path.join(root, 'incomplete');
  fs.writeFileSync(src, Buffer.alloc(512 * 1024));
  const controller = new AbortController();
  const read = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args) => {
    const stream = read(...args);
    stream.once('data', () => controller.abort());
    return stream;
  });
  await assert.rejects(copyFileStreaming(src, dst, { signal: controller.signal, chunkBytes: 16384 }), { code: 'STORAGE_CANCELLED' });
  assert.equal(fs.existsSync(dst), false);
  assert.equal((await copyFileStreaming(src, dst)).bytes, fs.statSync(src).size);
});

test('portable copy：内容/清单一致，进度回调被调用', async () => {
  const root = testDir('copy');
  const src = path.join(root, 'world');
  makeWorld(src, { regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  const progress = [];
  const copied = await copyTreePortable(src, path.join(root, 'dst'), { onProgress: (p) => progress.push(p) });
  const manifest = await buildManifest(src);
  assert.equal(copied.fileCount, manifest.fileCount);
  assert.equal(canonicalManifestHash(copied.files), manifest.manifestHash);
  assert.ok(progress.length > 0);
  assert.equal(progress.at(-1).phase, 'copy');
});

test('copy 拒绝越界 symlink', async () => {
  const root = testDir('copy-symlink');
  const src = path.join(root, 'world');
  makeWorld(src, { regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret'), 'secret');
  fs.symlinkSync(outside, path.join(src, 'escape'));
  await assert.rejects(copyTreePortable(src, path.join(root, 'dst')), (e) => e.code === 'PATH_ESCAPE');
});

test('copy 可取消：AbortSignal 中止并清理目标', async () => {
  const root = testDir('copy-cancel');
  const src = path.join(root, 'world');
  makeWorld(src, { regionCount: 4, regionMiB: 2, dimRegionCount: 0, playerdataCount: 4 });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(copyTreePortable(src, path.join(root, 'dst'), { signal: controller.signal }), (e) => e.code === 'STORAGE_CANCELLED');
});

test('受控 clone：APFS 同卷成功或明确 fallback，不静默失败', async () => {
  const root = testDir('clone');
  const src = path.join(root, 'world');
  makeWorld(src, { regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  const dst = path.join(root, 'cloned');
  const result = await cloneTreeViaCp(src, dst, { cpPath: '/bin/cp' });
  if (result.ok) {
    const srcFiles = scanTree(src).filter((e) => e.kind === 'file');
    const dstFiles = scanTree(dst).filter((e) => e.kind === 'file');
    assert.equal(dstFiles.length, srcFiles.length);
    const srcBytes = srcFiles.reduce((a, f) => a + f.size, 0);
    const dstBytes = dstFiles.reduce((a, f) => a + f.size, 0);
    assert.equal(dstBytes, srcBytes);
  } else {
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0);
    assert.ok(['cross-volume', 'cp-failed', 'cp-not-executable', 'dst-exists', 'clone-size-mismatch', 'spawn-error', 'clone-verify-failed'].includes(result.reason));
  }
  // 非绝对路径不能被当作 cp 执行
  const bad = await cloneTreeViaCp(src, path.join(root, 'bad'), { cpPath: 'cp' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'cpPath-not-absolute');
});

test('scanTreeAsync：默认任意 vanished 失败；仅 adapter 声明的白名单可忽略且记录', async () => {
  const { scanTreeAsync, normalizeIgnorePatterns } = await import('../../../backend/storage/copy.js');
  const realFsp = await import('node:fs/promises');
  const root = testDir('copy-vanish');
  const src = path.join(root, 'world');
  makeWorld(src, { regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  fs.writeFileSync(path.join(src, 'transient.tmp'), 'tmp');

  const missingPath = path.join(src, 'region', 'r.0.0.mca');
  const injected = {
    opendir: (...args) => realFsp.opendir(...args),
    readlink: (...args) => realFsp.readlink(...args),
    lstat: async (p, opts) => {
      if (p === missingPath) {
        const e = new Error('ENOENT injected');
        e.code = 'ENOENT';
        throw e;
      }
      return realFsp.lstat(p, opts);
    },
  };
  await assert.rejects(scanTreeAsync(src, { fsImpl: injected }), (e) => e.code === 'STORAGE_SOURCE_VANISHED');
  const collected = await scanTreeAsync(src, { fsImpl: injected, onVanished: 'ignore-collect' });
  assert.ok(collected.vanished.some((v) => v.path === 'region/r.0.0.mca'));
  assert.equal(collected.ignored.length, 0);

  // 只有白名单 basename 模式（*.tmp）的 vanished 才会被忽略并记录
  const ignoreMissing = async (p, opts) => {
    if (p.endsWith('transient.tmp')) {
      const e = new Error('ENOENT injected tmp');
      e.code = 'ENOENT';
      throw e;
    }
    return realFsp.lstat(p, opts);
  };
  const whitelisted = await scanTreeAsync(src, { fsImpl: { ...injected, lstat: ignoreMissing }, ignorePatterns: ['*.tmp'] });
  assert.ok(whitelisted.ignored.some((i) => i.path === 'transient.tmp'));
  assert.ok(whitelisted.vanished.some((v) => v.path === 'transient.tmp'));

  assert.throws(() => normalizeIgnorePatterns(['../evil']), (e) => e.code === 'STORAGE_CONFIG_INVALID');
  assert.throws(() => normalizeIgnorePatterns(['dir/*.tmp']), (e) => e.code === 'STORAGE_CONFIG_INVALID');
});
