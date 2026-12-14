import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactPath, removeCached } from '../../../backend/sources/cache.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { downloadCoreArtifact, listCoreLibrary, saveCoreLibraryDownload, verifyCoreLibraryEntry } from '../../../backend/sources/core-library.mjs';

test('library cache verifies actual bytes, reuses checked content, and keeps cancelled downloads unlisted', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mc001-core-library-test-'));
  const cacheRoot = join(root, 'artifacts');
  const downloadsRoot = join(root, 'downloads');
  const bytes = Buffer.from('verified synthetic core bytes');
  const digest = algorithm => createHash(algorithm).update(bytes).digest('hex');
  const hashes = { sha1: digest('sha1') };
  const sha256 = digest('sha256');
  const artifact = { source: 'mojang', url: 'https://piston-data.mojang.com/v1/objects/example/server.jar',
    fileName: 'server.jar', size: bytes.length, hashes };
  const key = createHash('sha256').update(JSON.stringify([artifact.source, artifact.url, artifact.size, hashes])).digest('hex');
  const plan = { source: 'mojang', gameVersion: '1.20.4', build: '1.20.4', artifact, key };
  t.after(async () => { await removeCached(cacheRoot, sha256); await rm(root, { recursive: true, force: true }); });
  const downloadImpl = async (url, { dest, timeoutMs, idleTimeoutMs }) => {
    assert.equal(timeoutMs, 30_000);
    assert.equal(idleTimeoutMs, 60_000);
    await writeFile(dest, bytes);
    return { finalUrl: url, hashes: { ...hashes, sha256 }, size: bytes.length };
  };
  const controller = new AbortController();
  await assert.rejects(saveCoreLibraryDownload(plan, {
    cacheRoot, downloadsRoot, signal: controller.signal, beginCommit: () => assert.fail('cancelled commit'),
    downloadImpl: async (...args) => { const result = await downloadImpl(...args); controller.abort(); return result; },
  }));
  assert.deepEqual(await listCoreLibrary(cacheRoot), []);
  let committed = 0;
  const record = await saveCoreLibraryDownload(plan, { cacheRoot, downloadsRoot, downloadImpl, beginCommit: () => committed++ });
  assert.equal(committed, 1);
  assert.equal(record.sha256, sha256);
  assert.deepEqual((await listCoreLibrary(cacheRoot)).map(item => [item.build, item.available]), [['1.20.4', true]]);
  assert.equal((await verifyCoreLibraryEntry(cacheRoot, key)).verified, true);
  const cancelCache = new AbortController();
  const checking = downloadCoreArtifact({ artifact, cacheRoot, downloadsRoot, signal: cancelCache.signal,
    downloadImpl: () => assert.fail('cancelled cache check contacted upstream') });
  cancelCache.abort();
  await assert.rejects(checking, { name: 'AbortError' });
  const center = new TransferCenter(root);
  const op = { id: 'hit', controller: new AbortController(), kind: 'core.library.download', progress: {} };
  center.register(op);
  const cached = await downloadCoreArtifact({
    artifact, cacheRoot, downloadsRoot, signal: op.controller.signal, downloadImpl: () => assert.fail('cache hit contacted upstream'),
  });
  center.finish(op);
  assert.equal(center.list()[0].receivedBytes, 0);
  assert.equal(cached.cacheHit, true);
  assert.deepEqual(await readFile(cached.cachePath), bytes);
  const file = artifactPath(cacheRoot, sha256);
  await chmod(file, 0o644);
  await writeFile(file, Buffer.alloc(bytes.length, 'x'));
  await chmod(file, 0o444);
  await assert.rejects(verifyCoreLibraryEntry(cacheRoot, key), { code: 'CORE_LIBRARY_VERIFY_FAILED' });
});
