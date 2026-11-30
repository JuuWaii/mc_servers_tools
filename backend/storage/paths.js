// 实例内存储布局与路径边界（R11）。
// 约定：所有可变路径都在实例根内；backups 默认在 <instance>/.mc-tools/backups，
// 可配置到外部卷（此时快照 staging 必须建在目标卷内，最后同卷 rename 生效）。
import fs from 'node:fs';
import path from 'node:path';
import { STORAGE_ERRORS } from './errors.js';
import { resolveInside } from '../runtime/isolation.js';

export const STORAGE_DIR = '.mc-tools';
export const SNAPSHOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 实例根下永远不当作世界/活跃数据的目录名（防递归快照与误恢复）。
export const RESERVED_DIRS = new Set([
  'backups',
  '.mc-tools',
  'cache',
  'logs',
  'plugins',
  'mods',
  'libraries',
  'config',
  'tmp',
  'server',
  'crash-reports',
]);

export function assertSnapshotId(id) {
  if (typeof id !== 'string' || !SNAPSHOT_ID_RE.test(id)) {
    throw STORAGE_ERRORS.INVALID_SNAPSHOT(undefined, { snapshotId: String(id) });
  }
  return id;
}

/** 实例存储布局。rootDir 来自 runtime.get(instanceId).rootDir，不接受外部任意路径。 */
export function instanceLayout(rootDir, { backupsDir = null } = {}) {
  const root = path.resolve(rootDir);
  const base = path.join(root, STORAGE_DIR);
  return {
    root,
    base,
    locks: path.join(base, 'locks'),
    manifests: path.join(base, 'manifests'),
    state: path.join(base, 'state.json'),
    sandbox: path.join(base, 'sandbox'),
    restoreStaging: path.join(base, 'restore-staging'),
    backups: backupsDir ? path.resolve(backupsDir) : path.join(base, 'backups'),
  };
}

export function ensureLayout(layout, { mode = 0o700 } = {}) {
  for (const dir of [layout.base, layout.locks, layout.manifests, layout.backups, layout.sandbox]) {
    fs.mkdirSync(dir, { recursive: true, mode });
  }
  return layout;
}

export function snapshotDir(layout, snapshotId) {
  assertSnapshotId(snapshotId);
  return path.join(layout.backups, snapshotId);
}

/** 校验相对路径：非空、非绝对、无 NUL、无 .. 段。 */
export function assertSafeRelPath(rel) {
  if (typeof rel !== 'string' || rel.length === 0) throw STORAGE_ERRORS.PATH_ESCAPE({ relative: String(rel) });
  if (rel.includes('\u0000') || path.isAbsolute(rel)) throw STORAGE_ERRORS.PATH_ESCAPE({ relative: rel, reason: 'absolute-or-nul' });
  const segments = rel.split(/[\\/]+/);
  if (segments.some((s) => s === '..')) throw STORAGE_ERRORS.PATH_ESCAPE({ relative: rel, reason: 'dotdot' });
  return rel;
}

/** 把实例内相对路径解析为绝对路径，拒绝 symlink 越界（复用 runtime 原语）。 */
export function resolveInstancePath(instanceRoot, rel) {
  assertSafeRelPath(rel);
  try {
    return resolveInside(instanceRoot, rel);
  } catch (error) {
    if (error?.code === 'PATH_ESCAPE') throw STORAGE_ERRORS.PATH_ESCAPE({ relative: rel, reason: 'symlink-escape' });
    throw error;
  }
}

/** 真实路径必须位于 root 内（用于备份目标/恢复 staging 的最终校验）。 */
export function assertRealPathInside(root, candidate, { label = 'path' } = {}) {
  const realRoot = fs.realpathSync(root);
  const abs = path.resolve(candidate);
  if (abs !== path.resolve(root) && !abs.startsWith(`${path.resolve(root)}${path.sep}`)) {
    throw STORAGE_ERRORS.PATH_ESCAPE({ label, candidate });
  }
  // 对已存在部分做 realpath 校验；不存在部分校验最近的已存在祖先。
  let probe = abs;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const real = fs.realpathSync(probe);
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
      throw STORAGE_ERRORS.PATH_ESCAPE({ label, candidate, real });
    }
  }
  return abs;
}

/** 同卷判断（APFS clone 快路径只在同卷尝试）。 */
export function sameVolume(a, b) {
  try {
    const devA = fs.statSync(a).dev;
    let probe = path.resolve(b);
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    return fs.statSync(probe).dev === devA;
  } catch {
    return false;
  }
}

/** 可用空间（字节）。statfs 可注入便于测试。 */
export function availableBytes(dir, statfsSync = fs.statfsSync) {
  const st = statfsSync(dir);
  return Number(st.bavail) * Number(st.bsize);
}

/**
 * 快照配额预检：保守按逻辑大小 * (1+manifestRatio) + margin。
 * 说明：APFS clone 实际占用远小于逻辑大小，这里是有意保守高估。
 */
export function checkQuota(dir, sourceBytes, { marginBytes = 256 * 1024 * 1024, manifestRatio = 0.02, statfsSync = fs.statfsSync } = {}) {
  const avail = availableBytes(dir, statfsSync);
  const estimated = Math.ceil(sourceBytes * (1 + manifestRatio));
  const required = estimated + marginBytes;
  return { ok: avail >= required, avail, estimated, required, shortfall: Math.max(0, required - avail) };
}

/** 安全删除目录：只删明确允许的实例内路径（staging/快照目录）。 */
export function removeDirSafe(dir, { allowedRoots = [] } = {}) {
  const abs = path.resolve(dir);
  if (abs === path.parse(abs).root) throw STORAGE_ERRORS.PATH_ESCAPE({ dir: abs, reason: 'root-dir' });
  if (allowedRoots.length) {
    const ok = allowedRoots.some((root) => {
      const r = path.resolve(root);
      return abs === r || abs.startsWith(`${r}${path.sep}`);
    });
    if (!ok) throw STORAGE_ERRORS.PATH_ESCAPE({ dir: abs, reason: 'not-allowed-root' });
  }
  fs.rmSync(abs, { recursive: true, force: true });
}
