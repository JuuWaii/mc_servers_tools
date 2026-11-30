// Round57 private ephemeral staging copy for new-instance export. It takes an
// explicit verified candidate manifest, re-verifies the read-only canonical
// source, and copies into a fresh owned temp root with O_NOFOLLOW/exclusive
// writes. No DB, no publication, no launch, no real worlds.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { verifyNewInstanceExportSource } from './new-instance-export-source.js';

const SHA_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILES = 10_000;

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function checkAbort(signal) { if (signal?.aborted) fail('EXPORT_STAGE_CANCELLED', 'staging cancelled'); }
function canonicalRel(value, label) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\')
    || value.startsWith('/') || value.endsWith('/') || value.includes('//')) fail('EXPORT_STAGE_MANIFEST_INVALID', `${label} 非 canonical`);
  const parts = value.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) fail('EXPORT_STAGE_MANIFEST_INVALID', `${label} 含空/./..`);
  return value;
}
function digestFacts(files, dirs) {
  return createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files, dirs })).digest('hex');
}
function validateManifest(sourceRoot, manifest) {
  if (!manifest || manifest.status !== 'source_verified' || manifest.rootRealpath !== sourceRoot) fail('EXPORT_STAGE_MANIFEST_INVALID', 'manifest 不是该 source 的 verified manifest');
  if (typeof manifest.manifestDigest !== 'string' || !SHA_RE.test(manifest.manifestDigest)) fail('EXPORT_STAGE_MANIFEST_INVALID', 'manifestDigest 不合法');
  if (!Array.isArray(manifest.files) || !Array.isArray(manifest.dirs)) fail('EXPORT_STAGE_MANIFEST_INVALID', 'files/dirs 缺失');
  if (manifest.files.length > MAX_FILES) fail('EXPORT_STAGE_LIMIT', '文件数超限');
  let total = 0;
  const files = [];
  for (const f of manifest.files) {
    if (!f || typeof f !== 'object') fail('EXPORT_STAGE_MANIFEST_INVALID', 'file 项非法');
    const rel = canonicalRel(f.rel, 'files.rel');
    if (!Number.isInteger(f.size) || f.size < 0 || f.size > MAX_FILE_BYTES || !SHA_RE.test(String(f.sha256))) fail('EXPORT_STAGE_MANIFEST_INVALID', 'file size/sha 非法');
    total += f.size; if (total > MAX_TOTAL_BYTES) fail('EXPORT_STAGE_LIMIT', '总大小超限');
    files.push({ rel, size: f.size, sha256: f.sha256 });
  }
  const dirs = manifest.dirs.map((d) => ({ rel: canonicalRel(d.rel, 'dirs.rel') }));
  if (digestFacts(files, dirs) !== manifest.manifestDigest) fail('EXPORT_STAGE_MANIFEST_INVALID', 'manifestDigest 与 files/dirs 不一致');
  return { files, dirs, totalBytes: total, manifestDigest: manifest.manifestDigest };
}

async function assertReadOnlyCanonicalRoot(root) {
  const st = await fsp.lstat(root);
  if (!st.isDirectory() || st.isSymbolicLink()) fail('EXPORT_STAGE_SOURCE_UNSAFE', 'source 必须是真实目录');
  if ((st.mode & 0o222) !== 0) fail('EXPORT_STAGE_SOURCE_UNSAFE', 'source 必须只读');
  if ((await fsp.realpath(root)) !== root) fail('EXPORT_STAGE_SOURCE_UNSAFE', 'source 必须 canonical');
}

async function hashFdBounded(handle, expectedSize, signal, label) {
  let hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 20);
  let pos = 0;
  while (pos < expectedSize) {
    checkAbort(signal);
    const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, expectedSize - pos), pos);
    if (bytesRead <= 0) fail('EXPORT_STAGE_COPY_VERIFY_FAILED', `${label} 读取提前 EOF`);
    hash.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest('hex');
}

async function verifyOutputFile(dst, expected, signal) {
  const l = await fsp.lstat(dst);
  if (l.isSymbolicLink() || !l.isFile() || l.nlink !== 1 || l.size !== expected.size) fail('EXPORT_STAGE_COPY_VERIFY_FAILED', 'staging file lstat 不一致');
  const h = await fsp.open(dst, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = await h.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== expected.size) fail('EXPORT_STAGE_COPY_VERIFY_FAILED', 'staging file fstat 不一致');
    const sha = await hashFdBounded(h, st.size, signal, 'staging file');
    if (sha !== expected.sha256) fail('EXPORT_STAGE_COPY_VERIFY_FAILED', 'staging file hash 不一致');
  } finally { try { await h.close(); } catch { /* ignore */ } }
}

async function copyFile(src, dst, expected, signal) {
  const pre = await fsp.lstat(src);
  if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1 || pre.size !== expected.size
    || (pre.mode & 0o222) !== 0) fail('EXPORT_STAGE_SOURCE_UNSAFE', `source file 不安全：${expected.rel}`);
  let inH = null, outH = null;
  try {
    inH = await fsp.open(src, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = await inH.stat();
    if (!st.isFile() || st.nlink !== 1 || st.dev !== pre.dev || st.ino !== pre.ino || st.size !== expected.size) fail('EXPORT_STAGE_SOURCE_CHANGED', 'source file 变化');
    outH = await fsp.open(dst, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = 0;
    while (pos < st.size) {
      checkAbort(signal);
      const { bytesRead } = await inH.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (bytesRead <= 0) fail('EXPORT_STAGE_SOURCE_CHANGED', 'source 读取 EOF');
      hash.update(buf.subarray(0, bytesRead));
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await outH.write(buf, written, bytesRead - written, pos + written);
        if (bytesWritten <= 0) fail('EXPORT_STAGE_WRITE_FAILED', 'staging 写入无进展');
        written += bytesWritten;
      }
      pos += bytesRead;
    }
    // Input hash is checked BEFORE closing the source handle.
    if (hash.digest('hex') !== expected.sha256) fail('EXPORT_STAGE_SOURCE_CHANGED', 'source 内容 sha 不一致');
    const post = await inH.stat();
    if (!post.isFile() || post.nlink !== 1 || post.dev !== st.dev || post.ino !== st.ino || post.size !== st.size) fail('EXPORT_STAGE_SOURCE_CHANGED', 'source 读取期间变化');
    await outH.sync();
    // No path-based chmod: chmod through the already-open destination handle.
    await outH.chmod(0o444);
    await outH.close(); outH = null;
    await inH.close(); inH = null;
    await verifyOutputFile(dst, expected, signal);
  } finally {
    if (outH !== null) { try { await outH.close(); } catch { /* ignore */ } }
    if (inH !== null) { try { await inH.close(); } catch { /* ignore */ } }
  }
}
async function verifyStagedTree(stageRoot, expected, signal) {
  const files = [], dirs = [];
  const walk = async (dir, relDir) => {
    checkAbort(signal);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (relDir === '' && ent.name === 'stage-owner.json') continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail('EXPORT_STAGE_COPY_VERIFY_FAILED', `staging 不安全条目：${rel}`);
      if (st.isDirectory()) { dirs.push({ rel }); await walk(abs, rel); }
      else {
        if (st.nlink !== 1 || (st.mode & 0o777) !== 0o444) fail('EXPORT_STAGE_COPY_VERIFY_FAILED', `staging 文件 mode/nlink 不一致：${rel}`);
        if (st.size > MAX_FILE_BYTES) fail('EXPORT_STAGE_LIMIT', `staging 文件过大：${rel}`);
        const h = await fsp.open(abs, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        let sha;
        try { sha = await hashFdBounded(h, st.size, signal, 'staging tree'); } finally { try { await h.close(); } catch { /* ignore */ } }
        files.push({ rel, size: st.size, sha256: sha });
      }
    }
  };
  await walk(stageRoot, '');
  files.sort((a, b) => a.rel < b.rel ? -1 : 1); dirs.sort((a, b) => a.rel < b.rel ? -1 : 1);
  const expFiles = expected.files.slice().sort((a, b) => a.rel < b.rel ? -1 : 1);
  const expDirs = expected.dirs.slice().sort((a, b) => a.rel < b.rel ? -1 : 1);
  if (JSON.stringify(files) !== JSON.stringify(expFiles) || JSON.stringify(dirs) !== JSON.stringify(expDirs)) fail('EXPORT_STAGE_TREE_MISMATCH', 'staging tree 与 manifest 不 exact');
  return { files, dirs, manifestDigest: digestFacts(files, dirs) };
}

async function readOwnerBounded(file) {
  let h = null;
  try {
    const lst = await fsp.lstat(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1 || lst.size <= 0 || lst.size > 4096) return null;
    h = await fsp.open(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = await h.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== lst.size) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let pos = 0;
    while (pos < st.size) {
      const { bytesRead } = await h.read(buf, pos, st.size - pos, pos);
      if (bytesRead <= 0) return null;
      pos += bytesRead;
    }
    const post = await h.stat();
    if (!post.isFile() || post.nlink !== 1 || post.dev !== st.dev || post.ino !== st.ino || post.size !== st.size) return null;
    return JSON.parse(buf.toString('utf8'));
  } catch { return null; }
  finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}

async function cleanupOwnedStage(stageRoot, identity, token) {
  if (!stageRoot || !identity || !token) return { removed: false, retained: true };
  try {
    const parent = path.dirname(stageRoot);
    const pst = await fsp.lstat(parent);
    if (!pst.isDirectory() || pst.isSymbolicLink() || (await fsp.realpath(parent)) !== parent) return { removed: false, retained: true };
    const rootSt = await fsp.lstat(stageRoot);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()
      || rootSt.dev !== identity.dev || rootSt.ino !== identity.ino) return { removed: false, retained: true };
    const owner = await readOwnerBounded(path.join(stageRoot, 'stage-owner.json'));
    if (!owner || owner.owner !== 'round57-export-stage/1' || owner.stageRoot !== stageRoot || owner.token !== token) {
      return { removed: false, retained: true };
    }
    // Make directories writable only via O_DIRECTORY|O_NOFOLLOW handle chmod.
    // Files are never chmod'ed (unlink needs only parent write); ambiguous nodes
    // abort cleanup and leave the owned temp retained for inspection.
    const dirs = [];
    const walk = async (dir) => {
      const lst = await fsp.lstat(dir);
      if (!lst.isDirectory() || lst.isSymbolicLink()) throw new Error('ambiguous dir');
      const h = await fsp.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | O_NOFOLLOW);
      try {
        const fst = await h.stat();
        if (!fst.isDirectory() || fst.dev !== lst.dev || fst.ino !== lst.ino) throw new Error('dir identity mismatch');
        await h.chmod(0o700);
      } finally { try { await h.close(); } catch { /* ignore */ } }
      dirs.push(dir);
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const ent of entries) {
        const p = path.join(dir, ent.name);
        const st = await fsp.lstat(p);
        if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) throw new Error('ambiguous entry');
        if (st.isDirectory()) await walk(p);
      }
    };
    await walk(stageRoot);
    // Re-read owner right before removal; identity/token must still match.
    const ownerAgain = await readOwnerBounded(path.join(stageRoot, 'stage-owner.json'));
    if (!ownerAgain || ownerAgain.token !== token) return { removed: false, retained: true };
    await fsp.rm(stageRoot, { recursive: true, force: true });
    return { removed: true, retained: false };
  } catch { return { removed: false, retained: true }; }
}

export async function stageVerifiedCandidateCopy({ sourceRoot, verifiedManifest, stagingParent, signal = null } = {}) {
  checkAbort(signal);
  if (typeof sourceRoot !== 'string' || !path.isAbsolute(sourceRoot)) fail('EXPORT_STAGE_SOURCE_UNSAFE', 'sourceRoot 必须绝对');
  const source = await fsp.realpath(sourceRoot);
  if (source !== sourceRoot) fail('EXPORT_STAGE_SOURCE_UNSAFE', 'sourceRoot 必须 canonical');
  await assertReadOnlyCanonicalRoot(sourceRoot);
  const expected = validateManifest(sourceRoot, verifiedManifest);
  if (typeof stagingParent !== 'string' || !path.isAbsolute(stagingParent)) fail('EXPORT_STAGE_PARENT_INVALID', 'stagingParent 必须绝对');
  let parent;
  try { parent = await fsp.realpath(stagingParent); } catch { fail('EXPORT_STAGE_PARENT_INVALID', 'stagingParent 不可用'); }
  if (parent !== stagingParent) fail('EXPORT_STAGE_PARENT_INVALID', 'stagingParent 必须 canonical');
  const pst = await fsp.lstat(parent);
  if (!pst.isDirectory() || pst.isSymbolicLink()) fail('EXPORT_STAGE_PARENT_INVALID', 'stagingParent 必须真实目录');
  const relToSource = path.relative(sourceRoot, parent);
  if (relToSource === '' || (!relToSource.startsWith('..') && !path.isAbsolute(relToSource))) fail('EXPORT_STAGE_PARENT_INSIDE_SOURCE', 'stagingParent 不得在 source 内');

  // Re-verify source exact facts before any writes; manifest alone is not authority.
  const sourceFacts = await verifyNewInstanceExportSource({ sourceRoot, signal });
  if (sourceFacts.manifestDigest !== expected.manifestDigest || sourceFacts.files.length !== expected.files.length || sourceFacts.dirs.length !== expected.dirs.length) {
    fail('EXPORT_STAGE_SOURCE_MISMATCH', 'source 与 verified manifest 不一致');
  }

  let stageRoot = null;
  let stageIdentity = null;
  let stageOwned = false;
  const ownerToken = randomUUID();
  try {
    const candidateRoot = path.join(parent, `mc001-export-stage-${randomUUID()}`);
    // Exclusive fresh known root. If mkdir fails (including preexisting), never
    // set stageRoot and never remove a path we did not create.
    await fsp.mkdir(candidateRoot, { mode: 0o700 });
    stageRoot = candidateRoot;
    const stageStat = await fsp.lstat(stageRoot);
    if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) fail('EXPORT_STAGE_UNSAFE', 'stageRoot 不安全');
    stageIdentity = { dev: stageStat.dev, ino: stageStat.ino };
    await fsp.writeFile(path.join(stageRoot, 'stage-owner.json'), JSON.stringify({ owner: 'round57-export-stage/1', stageRoot, token: ownerToken, createdAt: new Date().toISOString() }) + '\n', { mode: 0o600, flag: 'wx' });
    stageOwned = true;
    for (const d of expected.dirs.sort((a, b) => a.rel.split('/').length - b.rel.split('/').length || (a.rel < b.rel ? -1 : 1))) {
      checkAbort(signal);
      await fsp.mkdir(path.join(stageRoot, d.rel), { mode: 0o700 });
    }
    for (const f of expected.files) {
      checkAbort(signal);
      await copyFile(path.join(sourceRoot, f.rel), path.join(stageRoot, f.rel), f, signal);
    }
    for (const d of expected.dirs) {
      const abs = path.join(stageRoot, d.rel);
      const st = await fsp.lstat(abs);
      if (!st.isDirectory() || st.isSymbolicLink()) fail('EXPORT_STAGE_COPY_VERIFY_FAILED', 'staging dir 不安全');
      await fsp.chmod(abs, 0o555);
    }
    await fsp.chmod(stageRoot, 0o555);
    const verified = await verifyStagedTree(stageRoot, expected, signal);
    if (verified.manifestDigest !== expected.manifestDigest) fail('EXPORT_STAGE_TREE_MISMATCH', 'staging canonical manifest 摘要不一致');
    const sourceAfter = await verifyNewInstanceExportSource({ sourceRoot, signal });
    if (sourceAfter.manifestDigest !== expected.manifestDigest) fail('EXPORT_STAGE_SOURCE_CHANGED', 'stage 后 source 再次校验变化');
    return Object.freeze({
      status: 'staged_verified',
      stageRoot,
      sourceRoot,
      fileCount: verified.files.length,
      dirCount: verified.dirs.length,
      totalBytes: expected.totalBytes,
      manifestDigest: verified.manifestDigest,
      noPublish: true,
      noDb: true,
      noLaunch: true,
    });
  } catch (error) {
    if (stageOwned && stageIdentity) {
      const cleanup = await cleanupOwnedStage(stageRoot, stageIdentity, ownerToken);
      if (!cleanup.removed) { try { error.stageRoot = stageRoot; error.stageRetained = true; } catch { /* ignore */ } }
    }
    throw error;
  }
}
