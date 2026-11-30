// Round55 private source-fact verifier for new-instance export planning. It is
// READ-ONLY: verifies a canonical synthetic source root, rejects symlinks and
// hardlinks, proves the source is read-only, and emits a canonical manifest
// digest for planner facts. It never copies, mutates, publishes, or touches
// real worlds/instances.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const MAX_FILES = 10_000;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 32;
const MAX_REL_PATH = 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function checkAbort(signal) { if (signal?.aborted) fail('EXPORT_SOURCE_SCAN_CANCELLED', 'source scan cancelled'); }

function sameIdentity(st, snap) {
  return st.dev === snap.dev && st.ino === snap.ino && st.size === snap.size
    && st.mode === snap.mode && st.uid === snap.uid && st.gid === snap.gid
    && st.mtimeMs === snap.mtimeMs && st.ctimeMs === snap.ctimeMs;
}

async function hashFile(file, initial, signal) {
  if (initial.size > MAX_FILE_BYTES) fail('EXPORT_SOURCE_LIMIT', '单文件超过上限');
  checkAbort(signal);
  // Prepare-time lstat is the path identity; never trust open() alone.
  const prep = await fsp.lstat(file);
  if (prep.isSymbolicLink() || !prep.isFile() || prep.nlink !== 1 || !sameIdentity(prep, initial)) {
    fail('EXPORT_SOURCE_CHANGED', '文件 prep lstat 与扫描事实不一致');
  }
  let handle = null;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const pre = await handle.stat();
    if (!pre.isFile() || pre.nlink !== 1 || pre.size !== initial.size
      || pre.dev !== initial.dev || pre.ino !== initial.ino || pre.mode !== initial.mode) {
      fail('EXPORT_SOURCE_CHANGED', '文件 fstat/no-follow 与 prep 不一致');
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = 0;
    while (pos < pre.size) {
      checkAbort(signal);
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, pre.size - pos), pos);
      if (bytesRead <= 0) fail('EXPORT_SOURCE_CHANGED', '文件读取提前 EOF');
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    const post = await handle.stat();
    if (!post.isFile() || post.nlink !== 1 || post.dev !== pre.dev || post.ino !== pre.ino
      || post.size !== pre.size || post.mode !== pre.mode) {
      fail('EXPORT_SOURCE_CHANGED', '文件在扫描期间变化');
    }
    await handle.close(); handle = null;
    const after = await fsp.lstat(file);
    if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1 || !sameIdentity(after, initial)) {
      fail('EXPORT_SOURCE_CHANGED', '文件扫描后 lstat 与 prep/inode 不一致');
    }
    return hash.digest('hex');
  } finally { if (handle !== null) { try { await handle.close(); } catch { /* ignore */ } } }
}
export async function verifyNewInstanceExportSource({ sourceRoot, signal = null } = {}) {
  checkAbort(signal);
  if (typeof sourceRoot !== 'string' || !path.isAbsolute(sourceRoot)) fail('EXPORT_SOURCE_ROOT_INVALID', 'sourceRoot 必须是绝对路径');
  if (sourceRoot.includes('\0') || path.normalize(sourceRoot) !== sourceRoot) fail('EXPORT_SOURCE_ROOT_INVALID', 'sourceRoot 不是规范化绝对路径');
  let rootStat;
  try { rootStat = await fsp.lstat(sourceRoot); } catch { fail('EXPORT_SOURCE_ROOT_INVALID', 'sourceRoot 不可读'); }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('EXPORT_SOURCE_ROOT_INVALID', 'sourceRoot 必须是真实目录');
  let rootReal;
  try { rootReal = await fsp.realpath(sourceRoot); } catch { fail('EXPORT_SOURCE_ROOT_INVALID', 'sourceRoot realpath 不可用'); }
  if (rootReal !== sourceRoot) fail('EXPORT_SOURCE_ROOT_INVALID', 'sourceRoot 必须是强 canonical 路径');
  if ((rootStat.mode & 0o222) !== 0) fail('EXPORT_SOURCE_NOT_READONLY', 'sourceRoot 必须只读');

  const files = [];
  const dirs = [];
  const before = new Map();
  let totalBytes = 0;
  let entryCount = 0;

  const walk = async (dir, relDir, depth) => {
    checkAbort(signal);
    if (depth > MAX_DEPTH) fail('EXPORT_SOURCE_LIMIT', '目录深度超限');
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { fail('EXPORT_SOURCE_UNSAFE_ENTRY', '目录不可读'); }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const namesBefore = entries.map((e) => e.name);
    entryCount += entries.length;
    if (entryCount > MAX_ENTRIES) fail('EXPORT_SOURCE_LIMIT', '条目总数超限');
    if (files.length > MAX_FILES) fail('EXPORT_SOURCE_LIMIT', '文件数超限');
    for (const ent of entries) {
      checkAbort(signal);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (rel.length > MAX_REL_PATH) fail('EXPORT_SOURCE_LIMIT', '相对路径长度超限');
      const abs = path.join(dir, ent.name);
      let st;
      try { st = await fsp.lstat(abs); } catch { fail('EXPORT_SOURCE_UNSAFE_ENTRY', '条目不可读'); }
      if (st.isSymbolicLink()) fail('EXPORT_SOURCE_SYMLINK', `拒绝 symlink：${rel}`);
      if ((st.mode & 0o222) !== 0) fail('EXPORT_SOURCE_NOT_READONLY', `条目可写：${rel}`);
      if (st.isDirectory()) {
        const real = await fsp.realpath(abs);
        if (real !== path.join(rootReal, rel)) fail('EXPORT_SOURCE_SYMLINK', `目录非 canonical：${rel}`);
        dirs.push({ rel });
        before.set(rel, { type: 'dir', dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, mode: st.mode, uid: st.uid, gid: st.gid, size: st.size });
        await walk(abs, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) fail('EXPORT_SOURCE_UNSAFE_ENTRY', `拒绝非普通文件：${rel}`);
      if (st.nlink !== 1) fail('EXPORT_SOURCE_HARDLINK', `拒绝 hardlink：${rel}`);
      if (st.size > MAX_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_BYTES) fail('EXPORT_SOURCE_LIMIT', '总大小超限');
      const beforeFile = { type: 'file', dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, mode: st.mode, uid: st.uid, gid: st.gid, size: st.size };
      const sha256 = await hashFile(abs, beforeFile, signal);
      files.push({ rel, size: st.size, sha256 });
      totalBytes += st.size;
      before.set(rel, beforeFile);
    }
    const namesAfter = (await fsp.readdir(dir)).sort();
    if (JSON.stringify(namesAfter) !== JSON.stringify(namesBefore)) fail('EXPORT_SOURCE_CHANGED', `目录 entry-set 变化：${relDir || '.'}`);
  };

  const rootNamesBefore = (await fsp.readdir(sourceRoot)).sort();
  await walk(sourceRoot, '', 0);
  const rootNamesAfter = (await fsp.readdir(sourceRoot)).sort();
  if (JSON.stringify(rootNamesAfter) !== JSON.stringify(rootNamesBefore)) fail('EXPORT_SOURCE_CHANGED', 'sourceRoot entry-set 变化');
  checkAbort(signal);
  // Immutable proof: no file/dir identity/mtime/size changed during read scan.
  for (const [rel, snap] of before) {
    const abs = path.join(rootReal, rel);
    let now;
    try { now = await fsp.lstat(abs); } catch { fail('EXPORT_SOURCE_CHANGED', `扫描期间条目消失：${rel}`); }
    if (now.isSymbolicLink() || now.isDirectory() !== (snap.type === 'dir') || !sameIdentity(now, snap)) {
      fail('EXPORT_SOURCE_CHANGED', `扫描期间条目身份/ctime/owner/mode 变化：${rel}`);
    }
  }
  const rootNow = await fsp.lstat(sourceRoot);
  if (rootNow.isSymbolicLink() || !rootNow.isDirectory() || !sameIdentity(rootNow, rootStat)) {
    fail('EXPORT_SOURCE_CHANGED', '扫描期间 sourceRoot 身份/ctime/owner/mode 变化');
  }
  // Canonical manifest order is flat by relative path, not traversal DFS.
  const byRelativePath = (a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  files.sort(byRelativePath); dirs.sort(byRelativePath);
  const manifestDigest = createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files, dirs })).digest('hex');
  return Object.freeze({
    status: 'source_verified',
    rootRealpath: rootReal,
    fileCount: files.length,
    dirCount: dirs.length,
    totalBytes,
    manifestDigest,
    files: Object.freeze(files.map((f) => Object.freeze({ ...f }))),
    dirs: Object.freeze(dirs.map((d) => Object.freeze({ ...d }))),
    readOnly: true,
    stableDuringScan: true,
    tamperGuarantee: false,
    noCopy: true,
    noWrites: true,
  });
}
