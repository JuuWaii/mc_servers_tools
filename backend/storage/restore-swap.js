import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SNAPSHOT_ID_RE } from './paths.js';
import { STORAGE_ERRORS } from './errors.js';

export function directoryIdentity(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory() || fs.realpathSync(file) !== file) throw Error('unsafe directory');
  return [String(st.dev), String(st.ino), String(st.birthtimeNs)];
}

function same(a, b) {
  return a !== null && b !== null && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);
}

export function swapPaths(instanceRoot, rel, jobId) {
  if (!SNAPSHOT_ID_RE.test(jobId) || typeof rel !== 'string' ||
      rel.split('/').some(part => !part || part === '.' || part === '..' || /[\\\u0000]/u.test(part))) {
    throw STORAGE_ERRORS.PATH_ESCAPE({ reason: 'unsafe-restore-world' });
  }
  if (!fs.lstatSync(instanceRoot).isDirectory()) throw STORAGE_ERRORS.PATH_ESCAPE({ reason: 'unsafe-instance-root' });
  const root = fs.realpathSync(instanceRoot);
  const world = path.join(root, rel);
  const parent = path.dirname(world);
  const work = path.join(parent, `.mc001-restore-${jobId}`);
  return { root, world, parent, work, candidate: path.join(work, 'data'), old: path.join(work, 'old') };
}

export function treeDigest(entries, root) {
  const names = new Set();
  const rows = entries.map(entry => {
    const rel = entry.path;
    if (typeof rel !== 'string' || rel.split('/').some(part => !part || part === '.' || part === '..' || /[\\\u0000]/u.test(part)) || names.has(rel)) {
      throw Error('unsafe restore tree entry');
    }
    names.add(rel);
    if (entry.kind === 'dir') return [rel, 'dir'];
    if (entry.kind === 'file' && /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isSafeInteger(entry.size) && entry.size >= 0) {
      return [rel, 'file', entry.size, entry.sha256];
    }
    if (entry.kind === 'symlink' && typeof entry.target === 'string' && !path.isAbsolute(entry.target)) {
      const target = path.resolve(root, path.dirname(rel), entry.target);
      if (target === root || target.startsWith(root + path.sep)) return [rel, 'symlink', entry.target];
    }
    throw Error('unsupported restore tree entry');
  });
  rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export async function verifyAndSyncTree(root, expected, signal) {
  // Hash the actual staged files, sync each file and all directory entries
  // before recording intent. Symlink entries must resolve within this tree.
  const { buildManifest, fsyncDir } = await import('./manifest.js');
  const manifest = await buildManifest(root, { signal });
  if (treeDigest(manifest.entries, root) !== expected) throw Error('restore tree digest mismatch');
  const dirs = [];
  for (const entry of manifest.entries) {
    if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED();
    const file = path.join(root, entry.path);
    if (entry.kind === 'dir') {
      dirs.push(file);
    } else if (entry.kind === 'file') {
      if (fs.realpathSync(file) !== file) throw Error('unsafe restore file');
      const fd = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = await fd.stat();
        if (!st.isFile() || st.nlink !== 1 || st.size !== entry.size) throw Error('unsafe restore file');
        await fd.sync();
      } finally { await fd.close(); }
    } else {
      const resolved = fs.realpathSync(file);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) throw Error('unsafe restore link');
    }
  }
  for (const dir of dirs.sort((a, b) => b.length - a.length)) await fsyncDir(dir);
  await fsyncDir(root);
}

export function captureIntent(paths, rel, treeHash, previous, checks) {
  const root = directoryIdentity(paths.root);
  const parent = directoryIdentity(paths.parent);
  const work = directoryIdentity(paths.work);
  const candidate = directoryIdentity(paths.candidate);
  const live = directoryIdentity(paths.world);
  if (!root || !parent || !work || !candidate || parent[0] !== work[0] || parent[0] !== candidate[0] ||
      (previous !== null && (!same(live, previous) || parent[0] !== live[0])) ||
      (previous === null && live !== null) || directoryIdentity(paths.old) !== null) throw Error('restore target changed');
  return { version: 1, rel, root, parent, work, candidate, previous, treeHash, checks };
}

function observed(paths, intent) {
  if (!intent || intent.version !== 1 || !/^[a-f0-9]{64}$/.test(intent.treeHash ?? '') ||
      !same(directoryIdentity(paths.root), intent.root) || !same(directoryIdentity(paths.parent), intent.parent) ||
      !same(directoryIdentity(paths.work), intent.work)) throw Error('restore evidence unavailable');
  const world = directoryIdentity(paths.world);
  const candidate = directoryIdentity(paths.candidate);
  const old = directoryIdentity(paths.old);
  const originalAtWorld = intent.previous === null ? world === null : same(world, intent.previous);
  if (originalAtWorld && old === null && same(candidate, intent.candidate)) return 'before';
  if (world === null && same(old, intent.previous) && same(candidate, intent.candidate)) return 'between';
  const originalRetained = intent.previous === null ? old === null : same(old, intent.previous);
  if (same(world, intent.candidate) && candidate === null && originalRetained) return 'published';
  throw Error('restore layout cannot be proven');
}

async function syncParents(paths, syncDir) {
  await syncDir(paths.work);
  await syncDir(paths.parent);
}

export async function publishSwap(paths, intent, { rename, syncDir }) {
  if (observed(paths, intent) !== 'before') throw Error('restore target changed before swap');
  if (intent.previous !== null) {
    rename(paths.world, paths.old);
    await syncParents(paths, syncDir);
  }
  if (observed(paths, intent) !== (intent.previous === null ? 'before' : 'between')) throw Error('restore target changed during swap');
  rename(paths.candidate, paths.world);
  await syncParents(paths, syncDir);
  if (observed(paths, intent) !== 'published') throw Error('restore target changed after swap');
}

export async function reconcileSwap(paths, intent, { rename, syncDir }) {
  const state = observed(paths, intent);
  if (state === 'published') {
    await verifyAndSyncTree(paths.world, intent.treeHash);
    await syncParents(paths, syncDir);
    if (observed(paths, intent) !== 'published') throw Error('restore target changed during recovery');
    return 'published';
  }
  if (state === 'between') {
    // The original directory is the exact recorded object; never replace
    // an unexpected live directory or delete either of the two copies.
    rename(paths.old, paths.world);
  }
  await syncParents(paths, syncDir);
  if (observed(paths, intent) !== 'before') throw Error('restore target changed during rollback');
  return 'original';
}
