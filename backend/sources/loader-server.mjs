import { lstat, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { artifactPath } from './cache.mjs';
import { SOURCE_CATALOG } from './catalog.mjs';

const missing = error => { if (error.code !== 'ENOENT') throw error; return null; };
function check(ok) {
  if (!ok) throw Object.assign(new Error('原版服务端缓存校验失败'), { code: 'HASH_MISMATCH' });
}

// The shared vanilla library and both loaders use the same immutable blob.
// No instance paths, core-library index writes or installer-controlled URLs.
// A missing blob can be fetched; an unsafe or damaged one must fail closed.
// The caller verifies SHA-1 and SHA-256 again on a private, exclusive copy.
export async function fetchLoaderServer({ managerRoot, spec, downloadImpl, signal, progress }) {
  signal?.throwIfAborted();
  const { sha1, sha256, size } = spec.vanilla;
  const cacheRoot = join(managerRoot, 'cache', 'artifacts');
  const cachePath = artifactPath(cacheRoot, sha256);
  const downloadsRoot = join(managerRoot, 'cache', 'downloads');
  for (const dir of [dirname(cacheRoot), cacheRoot, dirname(cachePath), downloadsRoot]) {
    const info = await lstat(dir).catch(missing);
    if (info) check(info.isDirectory() && await realpath(dir) === dir);
  }
  let info = await lstat(cachePath).catch(missing);
  if (!info) {
    const url = 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar';
    const report = (bytes, _total, attempt = 1) =>
      progress?.({ phase: 'downloading', done: bytes, bytes, total: size, attempt });
    report(0);
    // TransferCenter keys queueing, ranges, pause and resume by the original
    // operation signal. Do not wrap it or provide a custom retry policy here.
    const result = await downloadImpl({
      artifact: {
        source: 'mojang', url, size, sha256, hashes: { sha1, sha256 },
        fileName: 'minecraft-server-' + spec.gameVersion + '.jar',
        trust: SOURCE_CATALOG.mojang.trust, license: SOURCE_CATALOG.mojang.license,
        upstream: { versionId: spec.gameVersion },
      },
      allowedHosts: ['piston-data.mojang.com'], maxBytes: size,
      cacheRoot, downloadsRoot, signal, onProgress: report,
    });
    signal?.throwIfAborted();
    check(result.verified && result.finalUrl === url && result.size === size &&
      result.hashes?.sha1 === sha1 && result.sha256 === sha256 && result.cachePath === cachePath);
    if (result.cacheHit) report(size);
    info = await lstat(cachePath);
  }
  check(info.isFile() && info.nlink === 1 && !(info.mode & 0o222) && info.size === size &&
    await realpath(cachePath) === cachePath);
  return cachePath;
}
