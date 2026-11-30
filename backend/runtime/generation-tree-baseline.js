// R91 private READ-ONLY rollback baseline collector for whole-tree generation
// slots (old stable-ID root + staging candidate). This is an in-memory byte/
// identity baseline, NOT a durable witness and NOT a post-first-write proof.
// It writes nothing, takes no lease, never renames/commits, and is not wired into
// lifecycle/startup gates. It mirrors the bounded O_NOFOLLOW/no-hardlink/pre-post
// identity invariants of generation-pre-first-write-capture.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_ENTRIES = 10_000;
const MAX_FILES = 10_000;
const MAX_DEPTH = 32;
const MAX_REL = 1024;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const SCHEMA = 1;

function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
function same(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs);
}
function sameRoot(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode);
}
function relPath(v) {
  if (typeof v !== 'string' || !v || v.includes('\0') || v.includes('\\') || v.startsWith('/') || v.endsWith('/') || v.includes('//') || v.length > MAX_REL) return false;
  return !v.split('/').some((p) => !p || p === '.' || p === '..');
}
function entryIdentity(st) {
  return { dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}
function dirIdentity(st) {
  return { dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}
function rootIdentityOf(st) { return { dev: st.dev, ino: st.ino, mode: st.mode }; }
function digestEntries(entries) { return sha(JSON.stringify({ schemaVersion: SCHEMA, entries })); }
function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const k of Object.keys(v)) deepFreeze(v[k]);
    Object.freeze(v);
  }
  return v;
}
function canonicalRootInput(root, label) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || root.includes('\0')) fail('BASELINE_ROOT_INVALID', `${label} 必须是 canonical 绝对路径`);
  return root;
}
async function openRootIdentity(root, label) {
  let lst;
  try { lst = await fsp.lstat(root); } catch (e) { fail(e?.code === 'ENOENT' ? 'BASELINE_ROOT_MISSING' : 'BASELINE_ROOT_UNSAFE', `${label} 不可读`, { cause: e?.code ?? null }); }
  if (!lst.isDirectory() || lst.isSymbolicLink()) fail('BASELINE_ROOT_UNSAFE', `${label} 必须是真实目录`);
  if ((await fsp.realpath(root)) !== root) fail('BASELINE_ROOT_UNSAFE', `${label} 非 canonical`);
  let h = null;
  try {
    h = await fsp.open(root, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const st = await h.stat();
    if (!st.isDirectory() || st.dev !== lst.dev || st.ino !== lst.ino || st.mode !== lst.mode) fail('BASELINE_ROOT_UNSAFE', `${label} lstat-open 身份不一致`);
    if (st.nlink < 1) fail('BASELINE_ROOT_UNSAFE', `${label} nlink 非法`);
    const post = await fsp.lstat(root);
    if (!post.isDirectory() || post.isSymbolicLink() || !sameRoot(post, st)) fail('BASELINE_ROOT_CHANGED', `${label} open 后身份变化`);
    return { lst: post, identity: rootIdentityOf(post) };
  } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}
async function scanTree(root, rootIdentity, label) {
  const entries = [];
  let files = 0; let dirs = 0; let totalBytes = 0; let enumerated = 0;
  const walk = async (dir, relDir, depth) => {
    if (depth > MAX_DEPTH) fail('BASELINE_LIMIT', `${label} 目录深度超限`);
    const dirPre = await fsp.lstat(dir);
    if (!dirPre.isDirectory() || dirPre.isSymbolicLink()) fail('BASELINE_UNSAFE', `${label} 含非目录/symlink 祖先`, { rel: relDir || '.' });
    if (dirPre.dev !== rootIdentity.dev) fail('BASELINE_VOLUME_MISMATCH', `${label} 含其它卷`, { rel: relDir || '.' });
    const names = [];
    for await (const entry of await fsp.opendir(dir)) {
      if (++enumerated > MAX_ENTRIES) fail('BASELINE_LIMIT', `${label} 条目超限`);
      names.push(entry.name);
    }
    names.sort();
    for (const name of names) {
      const rel = relDir ? `${relDir}/${name}` : name;
      if (!relPath(rel)) fail('BASELINE_UNSAFE', `${label} rel 非 canonical/超长`, { rel });
      const abs = path.join(dir, name);
      let st;
      try { st = await fsp.lstat(abs); } catch (e) { fail('BASELINE_CHANGED', `${label} 扫描中条目消失`, { rel, cause: e?.code ?? null }); }
      if (st.isSymbolicLink()) fail('BASELINE_UNSAFE', `${label} 含 symlink`, { rel });
      if (st.dev !== rootIdentity.dev) fail('BASELINE_VOLUME_MISMATCH', `${label} 含其它卷`, { rel });
      if (st.isDirectory()) {
        dirs += 1; entries.push({ rel, type: 'dir', ...dirIdentity(st) });
        if (entries.length > MAX_ENTRIES) fail('BASELINE_LIMIT', `${label} 条目超限`);
        await walk(abs, rel, depth + 1);
        const dirPost = await fsp.lstat(abs);
        if (!dirPost.isDirectory() || dirPost.isSymbolicLink() || !same(dirPost, st)) fail('BASELINE_CHANGED', `${label} 目录扫描期间变化`, { rel });
        continue;
      }
      if (!st.isFile()) fail('BASELINE_UNSAFE', `${label} 含非普通文件`, { rel });
      if (st.nlink !== 1) fail('BASELINE_UNSAFE', `${label} 含 hardlink`, { rel, nlink: st.nlink });
      if (!Number.isSafeInteger(st.size) || st.size < 0 || st.size > MAX_FILE_BYTES) fail('BASELINE_LIMIT', `${label} 文件 size 超限`, { rel, size: st.size });
      const nextTotal = totalBytes + st.size;
      if (!Number.isSafeInteger(nextTotal) || nextTotal > MAX_TOTAL_BYTES) fail('BASELINE_LIMIT', `${label} 总字节超限`, { totalBytes: nextTotal });
      files += 1;
      if (files > MAX_FILES) fail('BASELINE_LIMIT', `${label} 文件数超限`);
      let h = null;
      try {
        h = await fsp.open(abs, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        const opened = await h.stat();
        if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size || opened.nlink !== 1) fail('BASELINE_CHANGED', `${label} 文件 lstat-open 身份不一致`, { rel });
        const hash = createHash('sha256'); const buf = Buffer.allocUnsafe(1 << 20); let pos = 0;
        while (pos < opened.size) {
          const { bytesRead } = await h.read(buf, 0, Math.min(buf.length, opened.size - pos), pos);
          if (bytesRead <= 0) fail('BASELINE_CHANGED', `${label} 文件 EOF`, { rel });
          hash.update(buf.subarray(0, bytesRead)); pos += bytesRead;
        }
        const post = await h.stat();
        if (!same(post, opened)) fail('BASELINE_CHANGED', `${label} 文件读取期间变化`, { rel });
        const after = await fsp.lstat(abs);
        if (!after.isFile() || after.isSymbolicLink() || !same(after, post)) fail('BASELINE_CHANGED', `${label} 文件 lstat-post 变化`, { rel });
        entries.push({ rel, type: 'file', ...entryIdentity(opened), sha256: hash.digest('hex') });
      } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
      if (entries.length > MAX_ENTRIES) fail('BASELINE_LIMIT', `${label} 条目超限`);
      totalBytes = nextTotal;
    }
    const dirPost = await fsp.lstat(dir);
    if (!dirPost.isDirectory() || dirPost.isSymbolicLink() || !same(dirPost, dirPre)) fail('BASELINE_CHANGED', `${label} 目录扫描后变化`, { rel: relDir || '.' });
  };
  await walk(root, '', 0);
  const rootPost = await fsp.lstat(root);
  if (!rootPost.isDirectory() || rootPost.isSymbolicLink() || !sameRoot(rootPost, rootIdentity)) fail('BASELINE_ROOT_CHANGED', `${label} root 扫描后身份变化`);
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const seen = new Set();
  for (const e of entries) { if (seen.has(e.rel)) fail('BASELINE_DUPLICATE', `${label} duplicate rel`, { rel: e.rel }); seen.add(e.rel); }
  const parents = new Set(entries.map((e) => path.posix.dirname(e.rel)));
  const emptyDirs = entries.filter((e) => e.type === 'dir' && !parents.has(e.rel)).map((e) => e.rel);
  return {
    rootRealpath: root, rootIdentity: rootIdentityOf(rootPost), entries, fileCount: files, dirCount: dirs,
    emptyDirs, totalBytes, digest: digestEntries(entries),
  };
}
function validateBaselineTree(baseline, label) {
  if (!baseline || typeof baseline !== 'object' || baseline.schemaVersion !== SCHEMA || baseline.kind !== 'generation-tree-rollback-baseline') fail('BASELINE_SCHEMA_INVALID', `${label} baseline scheme 非法`);
  if (typeof baseline.rootRealpath !== 'string' || !path.isAbsolute(baseline.rootRealpath) || path.normalize(baseline.rootRealpath) !== baseline.rootRealpath) fail('BASELINE_SCHEMA_INVALID', `${label} rootRealpath 非法`);
  if (!baseline.rootIdentity || typeof baseline.rootIdentity !== 'object') fail('BASELINE_SCHEMA_INVALID', `${label} rootIdentity 缺失`);
  if (!Array.isArray(baseline.entries) || !Number.isInteger(baseline.fileCount) || !Number.isInteger(baseline.dirCount) || !Number.isInteger(baseline.totalBytes)) fail('BASELINE_SCHEMA_INVALID', `${label} entries/counts 非法`);
  let prev = null; const seen = new Set(); let files = 0; let dirs = 0; let total = 0;
  for (const e of baseline.entries) {
    if (!e || typeof e.rel !== 'string' || !relPath(e.rel) || seen.has(e.rel) || (e.type !== 'dir' && e.type !== 'file')) fail('BASELINE_SCHEMA_INVALID', `${label} entry 非法`);
    if (prev !== null && e.rel <= prev) fail('BASELINE_SCHEMA_INVALID', `${label} entries 非严格排序`);
    prev = e.rel; seen.add(e.rel);
    if (!Number.isInteger(e.dev) || !Number.isInteger(e.ino) || e.ino <= 0 || !Number.isInteger(e.mode) || !Number.isInteger(e.nlink) || !Number.isFinite(e.mtimeMs) || !Number.isFinite(e.ctimeMs) || (e.type === 'dir' && !Number.isInteger(e.size))) fail('BASELINE_SCHEMA_INVALID', `${label} entry identity 非法`);
    if (e.type === 'file') {
      files += 1;
      if (!Number.isInteger(e.size) || e.size < 0 || e.size > MAX_FILE_BYTES || e.nlink !== 1 || !/^[0-9a-f]{64}$/.test(String(e.sha256))) fail('BASELINE_SCHEMA_INVALID', `${label} file entry 非法`);
      total += e.size;
    } else { dirs += 1; }
  }
  if (files !== baseline.fileCount || dirs !== baseline.dirCount || total !== baseline.totalBytes) fail('BASELINE_SCHEMA_INVALID', `${label} counts 不一致`);
  if (baseline.digest !== digestEntries(baseline.entries)) fail('BASELINE_SCHEMA_INVALID', `${label} digest 不一致`);
  const emptyDirs = baseline.entries.filter((e) => e.type === 'dir' && !baseline.entries.some((o) => o.rel.startsWith(`${e.rel}/`))).map((e) => e.rel);
  if (JSON.stringify(emptyDirs) !== JSON.stringify(baseline.emptyDirs)) fail('BASELINE_SCHEMA_INVALID', `${label} emptyDirs 不一致`);
  return baseline;
}
function compareScanned(baseline, scanned, label) {
  if (JSON.stringify(baseline.rootIdentity) !== JSON.stringify(scanned.rootIdentity)) fail('BASELINE_ROOT_CHANGED', `${label} root identity 变化`);
  if (baseline.digest !== scanned.digest || baseline.fileCount !== scanned.fileCount || baseline.dirCount !== scanned.dirCount || baseline.totalBytes !== scanned.totalBytes) {
    const byRel = new Map(baseline.entries.map((e) => [e.rel, e]));
    const actual = new Map(scanned.entries.map((e) => [e.rel, e]));
    let pathAt = null; let reason = 'tree';
    for (const e of baseline.entries) {
      const a = actual.get(e.rel);
      if (!a) { pathAt = e.rel; reason = 'missing'; break; }
      if (JSON.stringify(a) !== JSON.stringify(e)) { pathAt = e.rel; reason = 'changed'; break; }
    }
    if (!pathAt) {
      for (const e of scanned.entries) if (!byRel.has(e.rel)) { pathAt = e.rel; reason = 'added'; break; }
    }
    fail('BASELINE_DRIFT', `${label} tree baseline drift`, { path: pathAt, reason });
  }
  return true;
}

export async function collectGenerationTreeBaseline({ root, label = 'tree' } = {}) {
  const abs = canonicalRootInput(root, label);
  const rootInfo = await openRootIdentity(abs, label);
  const scanned = await scanTree(abs, rootInfo.lst, label);
  const baseline = {
    schemaVersion: SCHEMA,
    kind: 'generation-tree-rollback-baseline',
    label,
    rootRealpath: abs,
    rootIdentity: rootInfo.identity,
    entries: scanned.entries,
    fileCount: scanned.fileCount,
    dirCount: scanned.dirCount,
    emptyDirs: scanned.emptyDirs,
    totalBytes: scanned.totalBytes,
    digest: scanned.digest,
  };
  validateBaselineTree(baseline, label);
  return deepFreeze(baseline);
}

export async function recheckGenerationTreeBaseline({ root, baseline } = {}) {
  if (!baseline || typeof baseline !== 'object') fail('BASELINE_SCHEMA_INVALID', 'baseline 缺失');
  validateBaselineTree(baseline, baseline.label ?? 'baseline');
  const abs = canonicalRootInput(root, baseline.label ?? 'root');
  if (abs !== baseline.rootRealpath) fail('BASELINE_ROOT_MISMATCH', 'root 与 baseline.rootRealpath 不一致');
  const rootInfo = await openRootIdentity(abs, baseline.label ?? 'root');
  const scanned = await scanTree(abs, rootInfo.lst, baseline.label ?? 'root');
  compareScanned(baseline, scanned, baseline.label ?? 'root');
  return deepFreeze({ schemaVersion: SCHEMA, status: 'baseline_unchanged', label: baseline.label, rootRealpath: baseline.rootRealpath, digest: baseline.digest, fileCount: baseline.fileCount, dirCount: baseline.dirCount, emptyDirs: baseline.emptyDirs, noWrites: true });
}

function disjoint(a, b) {
  return a !== b && !a.startsWith(`${b}${path.sep}`) && !b.startsWith(`${a}${path.sep}`);
}
export async function collectGenerationPairBaseline({ oldRoot, stagingRoot } = {}) {
  const a = canonicalRootInput(oldRoot, 'oldRoot');
  const b = canonicalRootInput(stagingRoot, 'stagingRoot');
  if (!disjoint(a, b)) fail('BASELINE_ROOT_OVERLAP', 'oldRoot/stagingRoot 不能相同或父子重叠');
  const old = await collectGenerationTreeBaseline({ root: a, label: 'old' });
  const staging = await collectGenerationTreeBaseline({ root: b, label: 'staging' });
  if (old.rootIdentity.dev !== staging.rootIdentity.dev) fail('BASELINE_VOLUME_MISMATCH', 'old/staging 必须同 volume');
  const pair = {
    schemaVersion: SCHEMA, kind: 'generation-pair-rollback-baseline',
    old, staging,
    pairDigest: sha(JSON.stringify({ old: old.digest, staging: staging.digest })),
  };
  return deepFreeze(pair);
}

export async function recheckGenerationPairBaseline({ oldRoot, stagingRoot, baseline } = {}) {
  if (!baseline || typeof baseline !== 'object' || baseline.schemaVersion !== SCHEMA || baseline.kind !== 'generation-pair-rollback-baseline') fail('BASELINE_SCHEMA_INVALID', 'pair baseline 非法');
  const a = canonicalRootInput(oldRoot, 'oldRoot'); const b = canonicalRootInput(stagingRoot, 'stagingRoot');
  if (!disjoint(a, b)) fail('BASELINE_ROOT_OVERLAP', 'oldRoot/stagingRoot 不能相同或父子重叠');
  validateBaselineTree(baseline.old, 'old'); validateBaselineTree(baseline.staging, 'staging');
  if (a !== baseline.old.rootRealpath || b !== baseline.staging.rootRealpath) fail('BASELINE_ROOT_MISMATCH', 'pair roots 与 baseline 不一致');
  const old = await recheckGenerationTreeBaseline({ root: a, baseline: baseline.old });
  const staging = await recheckGenerationTreeBaseline({ root: b, baseline: baseline.staging });
  const pairDigest = sha(JSON.stringify({ old: baseline.old.digest, staging: baseline.staging.digest }));
  if (pairDigest !== baseline.pairDigest) fail('BASELINE_SCHEMA_INVALID', 'pairDigest 不一致');
  return deepFreeze({ schemaVersion: SCHEMA, status: 'pair_baseline_unchanged', old, staging, pairDigest, noWrites: true });
}
