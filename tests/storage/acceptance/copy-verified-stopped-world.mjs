// Round46 test-only verifier/copy for the pinned Round45 frozen stopped world.
//
// It treats the Round45 lineage.json as the pin, verifies the frozen world against
// it, and copies to a brand-new candidate root using bounded, no-follow, stable
// per-file digests. It never starts Java/MC, never writes the source, and never
// reads unrelated/historical worlds. The returned proof contains no absolute paths.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const VERIFIED_WORLD_COPY_SCHEMA = 'mc001.verified-stopped-world-copy.v1';
export const DEFAULT_COPY_CAPS = Object.freeze({
  maxFiles: 4096,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxDepth: 64,
  maxLineageBytes: 4 * 1024 * 1024,
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function fail(code, message) { return Object.assign(new Error(message), { code }); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  for (const part of rel.split('/')) if (!part || part === '.' || part === '..') return false;
  return true;
}
function hashFdBounded(fd, expectedSize) {
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  let pos = 0;
  while (pos < expectedSize) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, expectedSize - pos), pos);
    if (n <= 0) throw fail('WORLD_COPY_READ_INCOMPLETE', 'source file ended early');
    h.update(buf.subarray(0, n));
    pos += n;
  }
  if (fs.readSync(fd, buf, 0, 1, expectedSize) > 0) throw fail('WORLD_COPY_GROWTH', 'source file grew during copy');
  return { sha256: h.digest('hex'), size: pos };
}
function openSourceFile(file, expectedSize, caps) {
  let st;
  try { st = fs.lstatSync(file); } catch { throw fail('WORLD_COPY_SOURCE_MISSING', 'source file missing'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw fail('WORLD_COPY_SOURCE_LINK', 'source must be single-link regular file');
  if (!Number.isSafeInteger(st.size) || st.size !== expectedSize || st.size > caps.maxFileBytes) throw fail('WORLD_COPY_SOURCE_SIZE', 'source size mismatch/cap');
  if ((st.mode & 0o222) !== 0) throw fail('WORLD_COPY_SOURCE_NOT_READ_ONLY', 'source file is not read-only');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
  const opened = fs.fstatSync(fd);
  if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size) {
    fs.closeSync(fd);
    throw fail('WORLD_COPY_SOURCE_RACE', 'source file identity changed before open');
  }
  return { fd, st: opened };
}
function walkSource(root, caps) {
  const dirs = [];
  const files = [];
  const stack = [[root, '', 0]];
  while (stack.length) {
    const [abs, rel, depth] = stack.pop();
    if (depth > caps.maxDepth) throw fail('WORLD_COPY_DEPTH_CAP', 'source depth cap exceeded');
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { throw fail('WORLD_COPY_SOURCE_UNREADABLE', 'source dir unreadable'); }
    for (const ent of entries) {
      const childAbs = path.join(abs, ent.name);
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) throw fail('WORLD_COPY_SYMLINK', 'source contains symlink');
      if (st.isDirectory()) {
        dirs.push(childRel);
        stack.push([childAbs, childRel, depth + 1]);
      } else if (st.isFile()) {
        if (st.nlink !== 1) throw fail('WORLD_COPY_HARDLINK', 'source file has multiple links');
        if (!Number.isSafeInteger(st.size) || st.size > caps.maxFileBytes) throw fail('WORLD_COPY_FILE_CAP', 'source file cap exceeded');
        files.push({ rel: childRel, size: st.size, mode: Number(st.mode & 0o777) });
        if (files.length > caps.maxFiles) throw fail('WORLD_COPY_FILE_CAP', 'source file-count cap exceeded');
      } else {
        throw fail('WORLD_COPY_UNSUPPORTED_TYPE', 'source contains unsupported file type');
      }
    }
  }
  dirs.sort();
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > caps.maxTotalBytes) throw fail('WORLD_COPY_TOTAL_CAP', 'source total-bytes cap exceeded');
  return { dirs, files, totalBytes };
}
function readLineage(lineagePath, expectedLineageSha256, caps) {
  const abs = path.resolve(lineagePath);
  let st;
  try { st = fs.lstatSync(abs); } catch { throw fail('WORLD_COPY_LINEAGE_MISSING', 'lineage report missing'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw fail('WORLD_COPY_LINEAGE_LINK', 'lineage must be single-link regular file');
  if (st.size <= 0 || st.size > caps.maxLineageBytes) throw fail('WORLD_COPY_LINEAGE_CAP', 'lineage size cap');
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | O_NOFOLLOW);
  let raw;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size) throw fail('WORLD_COPY_LINEAGE_RACE', 'lineage identity changed');
    raw = Buffer.allocUnsafe(st.size);
    let pos = 0;
    while (pos < st.size) {
      const n = fs.readSync(fd, raw, pos, st.size - pos, pos);
      if (n <= 0) throw fail('WORLD_COPY_LINEAGE_READ', 'lineage ended early');
      pos += n;
    }
    if (fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, st.size) > 0) throw fail('WORLD_COPY_LINEAGE_GROWTH', 'lineage grew');
  } finally { fs.closeSync(fd); }
  const lineageSha256 = sha256(raw);
  if (expectedLineageSha256 !== null && expectedLineageSha256 !== undefined) {
    if (!SHA_RE.test(String(expectedLineageSha256)) || expectedLineageSha256 !== lineageSha256) throw fail('WORLD_COPY_LINEAGE_PIN_MISMATCH', 'lineage report does not match pinned sha256');
  }
  let doc;
  try { doc = JSON.parse(raw.toString('utf8')); } catch { throw fail('WORLD_COPY_LINEAGE_PARSE', 'lineage JSON invalid'); }
  if (!doc || doc.core !== 'vanilla' || doc.mcVersion !== '1.20.4') throw fail('WORLD_COPY_LINEAGE_CORE', 'unexpected lineage core/version');
  if (!UUID_RE.test(String(doc.snapshotId ?? ''))) throw fail('WORLD_COPY_LINEAGE_SNAPSHOT', 'snapshotId invalid');
  const proof = doc.proof;
  if (!proof || proof.schema !== 'mc001.stopped-world-proof.v1' || proof.status !== 'verified' || proof.consistency !== 'stopped') throw fail('WORLD_COPY_LINEAGE_PROOF', 'proof schema/status invalid');
  if (proof.snapshotId !== doc.snapshotId || !UUID_RE.test(String(proof.instanceId ?? '')) || !UUID_RE.test(String(proof.worldId ?? ''))) throw fail('WORLD_COPY_LINEAGE_IDS', 'proof ids invalid');
  if (!SHA_RE.test(String(proof.manifestHash ?? '')) || !SHA_RE.test(String(proof.digest ?? ''))) throw fail('WORLD_COPY_LINEAGE_HASH', 'proof hash invalid');
  if (!Array.isArray(doc.entries) || doc.entries.length === 0 || doc.entries.length > caps.maxFiles) throw fail('WORLD_COPY_LINEAGE_ENTRIES', 'entries invalid/cap');
  const entries = [];
  let totalBytes = 0;
  let prev = null;
  for (const item of doc.entries) {
    if (!Array.isArray(item) || item.length !== 3) throw fail('WORLD_COPY_LINEAGE_ENTRY', 'entry tuple invalid');
    const [rel, size, sha] = item;
    if (!safeRel(rel) || !Number.isSafeInteger(size) || size < 0 || !SHA_RE.test(String(sha))) throw fail('WORLD_COPY_LINEAGE_ENTRY', 'entry fields invalid');
    if (prev !== null && rel <= prev) throw fail('WORLD_COPY_LINEAGE_ORDER', 'entries not strictly sorted');
    prev = rel;
    totalBytes += size;
    if (totalBytes > caps.maxTotalBytes) throw fail('WORLD_COPY_LINEAGE_CAP', 'entries total cap');
    entries.push({ rel, size, sha256: sha });
  }
  if (proof.fileCount !== entries.length || doc.tree?.files !== entries.length) throw fail('WORLD_COPY_LINEAGE_COUNT', 'file count mismatch');
  if (proof.totalBytes !== totalBytes) throw fail('WORLD_COPY_LINEAGE_BYTES', 'total bytes mismatch');
  const computedTree = sha256(JSON.stringify(doc.entries));
  if (computedTree !== doc.tree.sha256 || !SHA_RE.test(String(doc.tree.sha256))) throw fail('WORLD_COPY_LINEAGE_TREE', 'tree digest mismatch');
  return { abs, lineageSha256, doc, entries, totalBytes, treeSha256: computedTree };
}

/**
 * @param {{
 *   lineagePath: string,
 *   sourceWorldPath: string,
 *   candidateRoot: string,
 *   expectedLineageSha256?: string|null,
 *   caps?: Partial<typeof DEFAULT_COPY_CAPS>,
 *   now?: ()=>number,
 * }} opts
 */
export async function copyVerifiedStoppedWorld({
  lineagePath, sourceWorldPath, candidateRoot,
  expectedLineageSha256 = null, caps: capOverrides = {}, now = Date.now,
} = {}) {
  const caps = { ...DEFAULT_COPY_CAPS, ...capOverrides };
  for (const [key, value] of Object.entries(caps)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw fail('WORLD_COPY_CAPS_INVALID', `invalid cap ${key}`);
  }
  for (const key of ['maxFiles', 'maxFileBytes', 'maxTotalBytes', 'maxDepth', 'maxLineageBytes']) {
    if (!(key in caps) || caps[key] > DEFAULT_COPY_CAPS[key] * 8) throw fail('WORLD_COPY_CAPS_INVALID', `cap too large: ${key}`);
  }
  if (typeof lineagePath !== 'string' || !path.isAbsolute(lineagePath)) throw fail('WORLD_COPY_LINEAGE_PATH', 'lineagePath must be absolute');
  if (typeof sourceWorldPath !== 'string' || !path.isAbsolute(sourceWorldPath)) throw fail('WORLD_COPY_SOURCE_PATH', 'sourceWorldPath must be absolute');
  if (typeof candidateRoot !== 'string' || !path.isAbsolute(candidateRoot)) throw fail('WORLD_COPY_CANDIDATE_PATH', 'candidateRoot must be absolute');

  const lineage = readLineage(lineagePath, expectedLineageSha256, caps);
  const lineageRootReal = fs.realpathSync(path.dirname(lineage.abs));
  const expectedSource = path.join(lineageRootReal, 'world');
  let sourceReal;
  try { sourceReal = fs.realpathSync(sourceWorldPath); } catch { throw fail('WORLD_COPY_SOURCE_MISSING', 'source world missing'); }
  if (sourceReal !== path.resolve(sourceWorldPath) || sourceReal !== expectedSource) throw fail('WORLD_COPY_SOURCE_LINEAGE_MISMATCH', 'source world is not the lineage-adjacent world/no-symlink path');
  const sourceStat = fs.lstatSync(sourceReal);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw fail('WORLD_COPY_SOURCE_ROOT', 'source root must be real directory');

  const candidateResolved = path.resolve(candidateRoot);
  const candidateParent = path.dirname(candidateResolved);
  let parentReal;
  try { parentReal = fs.realpathSync(candidateParent); } catch { throw fail('WORLD_COPY_CANDIDATE_PARENT', 'candidate parent missing'); }
  if (parentReal !== candidateParent) throw fail('WORLD_COPY_CANDIDATE_PARENT_LINK', 'candidate parent is symlink');
  if (candidateResolved === sourceReal || candidateResolved.startsWith(`${sourceReal}${path.sep}`)
    || candidateResolved === lineageRootReal || candidateResolved.startsWith(`${lineageRootReal}${path.sep}`)) {
    throw fail('WORLD_COPY_CANDIDATE_OVERLAP', 'candidate must not overlap frozen lineage/source');
  }
  if (fs.existsSync(candidateResolved)) throw fail('WORLD_COPY_CANDIDATE_EXISTS', 'candidate root must not exist');
  fs.mkdirSync(candidateResolved, { mode: 0o700 });

  try {
    const source = walkSource(sourceReal, caps);
    if (source.files.length !== lineage.entries.length || source.totalBytes !== lineage.totalBytes) throw fail('WORLD_COPY_SOURCE_TREE_MISMATCH', 'source file set/count does not match lineage');
    const byPath = new Map(source.files.map((f) => [f.rel, f]));
    for (const entry of lineage.entries) {
      const hit = byPath.get(entry.rel);
      if (!hit || hit.size !== entry.size) throw fail('WORLD_COPY_SOURCE_TREE_MISMATCH', 'source path/size does not match lineage');
    }

    // Verify all source hashes first (stable digest from pinned fds), then copy the same bytes.
    for (const entry of lineage.entries) {
      const opened = openSourceFile(path.join(sourceReal, entry.rel), entry.size, caps);
      try {
        const hash = hashFdBounded(opened.fd, entry.size).sha256;
        if (hash !== entry.sha256) throw fail('WORLD_COPY_SOURCE_HASH', 'source hash does not match lineage');
      } finally { fs.closeSync(opened.fd); }
    }

    for (const dir of source.dirs) fs.mkdirSync(path.join(candidateResolved, dir), { recursive: true, mode: 0o700 });
    const destEntries = [];
    for (const entry of lineage.entries) {
      const srcPath = path.join(sourceReal, entry.rel);
      const dstPath = path.join(candidateResolved, entry.rel);
      fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
      const opened = openSourceFile(srcPath, entry.size, caps);
      let destFd;
      try {
        destFd = fs.openSync(dstPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
        const buf = Buffer.allocUnsafe(1024 * 1024);
        let pos = 0;
        while (pos < entry.size) {
          const n = fs.readSync(opened.fd, buf, 0, Math.min(buf.length, entry.size - pos), pos);
          if (n <= 0) throw fail('WORLD_COPY_READ_INCOMPLETE', 'source ended during copy');
          let written = 0;
          while (written < n) written += fs.writeSync(destFd, buf, written, n - written, pos + written);
          pos += n;
        }
        if (fs.readSync(opened.fd, Buffer.allocUnsafe(1), 0, 1, entry.size) > 0) throw fail('WORLD_COPY_GROWTH', 'source grew during copy');
        const after = fs.fstatSync(opened.fd);
        if (after.dev !== opened.st.dev || after.ino !== opened.st.ino || after.size !== entry.size || after.nlink !== 1) throw fail('WORLD_COPY_SOURCE_CHANGED', 'source fd changed during copy');
        fs.fsyncSync(destFd);
      } finally {
        if (destFd !== undefined) fs.closeSync(destFd);
        fs.closeSync(opened.fd);
      }
      const dstStat = fs.lstatSync(dstPath);
      if (!dstStat.isFile() || dstStat.isSymbolicLink() || dstStat.nlink !== 1 || dstStat.size !== entry.size) throw fail('WORLD_COPY_DEST_STAT', 'destination file invalid');
      fs.chmodSync(dstPath, 0o600);
      const dstFd = fs.openSync(dstPath, fs.constants.O_RDONLY | O_NOFOLLOW);
      let dstHash;
      try { dstHash = hashFdBounded(dstFd, entry.size).sha256; } finally { fs.closeSync(dstFd); }
      if (dstHash !== entry.sha256) throw fail('WORLD_COPY_DEST_HASH', 'destination hash mismatch');
      destEntries.push([entry.rel, entry.size, dstHash]);
    }

    // Source must be unchanged and still read-only after the copy.
    const afterSource = walkSource(sourceReal, caps);
    if (afterSource.files.length !== source.files.length || afterSource.totalBytes !== source.totalBytes) throw fail('WORLD_COPY_SOURCE_CHANGED', 'source tree changed after copy');
    for (const entry of lineage.entries) {
      const opened = openSourceFile(path.join(sourceReal, entry.rel), entry.size, caps);
      try {
        if (hashFdBounded(opened.fd, entry.size).sha256 !== entry.sha256) throw fail('WORLD_COPY_SOURCE_CHANGED', 'source hash changed after copy');
      } finally { fs.closeSync(opened.fd); }
    }
    const destTree = sha256(JSON.stringify(destEntries));
    if (destTree !== lineage.treeSha256) throw fail('WORLD_COPY_DEST_TREE', 'destination tree digest mismatch');
    fsyncDir(candidateResolved);

    return Object.freeze({
      schema: VERIFIED_WORLD_COPY_SCHEMA,
      status: 'copied',
      lineageSha256: lineage.lineageSha256,
      snapshotId: lineage.doc.snapshotId,
      worldId: lineage.doc.proof.worldId,
      fileCount: lineage.entries.length,
      totalBytes: lineage.totalBytes,
      sourceTreeSha256: lineage.treeSha256,
      destinationTreeSha256: destTree,
      perFileDigest: destTree,
      sourceReadOnly: true,
      sourceUnchanged: true,
      destinationEqual: true,
      copiedAtMs: now(),
    });
  } catch (error) {
    try { fs.rmSync(candidateResolved, { recursive: true, force: true }); } catch { /* only own candidate */ }
    throw error;
  }
}

function fsyncDir(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
