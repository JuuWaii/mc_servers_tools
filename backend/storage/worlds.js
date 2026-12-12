// 世界发现与稳定身份。不能按文件夹名认世界，也不能把 level.dat 内容 hash 当主键：
// - world_uid 由注册表（repo）生成并持久化（UUIDv7）；
// - level_fingerprint 只用于改名/迁移后的重新识别，以及导入时的"疑似同一世界"提示；
// - DIM-1/DIM1 是维度子目录，不是独立世界；backups/.mc-tools 下的世界不参与发现。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseLevelDat, getPath } from './nbt.js';
import { RESERVED_DIRS, assertRealPathInside } from './paths.js';
import { resolveWorldRoot } from '../runtime/isolation.js';

const LEVEL_DAT_MAX_BYTES = 64 * 1024 * 1024;

export function levelFingerprint(buffer) {
  const lvl = parseLevelDat(buffer);
  const canonical = JSON.stringify({
    dataVersion: getPath(lvl, 'Data/DataVersion') ?? null,
    levelName: getPath(lvl, 'Data/LevelName') ?? null,
    versionName: getPath(lvl, 'Data/Version/Name') ?? null,
    randomSeed: String(getPath(lvl, 'Data/RandomSeed') ?? ''),
    spawn: [getPath(lvl, 'Data/SpawnX') ?? null, getPath(lvl, 'Data/SpawnY') ?? null, getPath(lvl, 'Data/SpawnZ') ?? null],
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function readWorldMeta(worldAbs, { fingerprintBuffer = null } = {}) {
  const levelDat = path.join(worldAbs, 'level.dat');
  let buffer = fingerprintBuffer;
  if (!buffer) {
    const fd = fs.openSync(levelDat, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > LEVEL_DAT_MAX_BYTES) {
        throw new Error('无法读取安全的 level.dat');
      }
      buffer = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < buffer.length) {
        const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!count) throw new Error('level.dat 在读取时发生变化');
        offset += count;
      }
      const after = fs.fstatSync(fd);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('level.dat 在读取时发生变化');
    } finally {
      fs.closeSync(fd);
    }
  }
  const lvl = parseLevelDat(buffer);
  return {
    levelName: getPath(lvl, 'Data/LevelName') ?? null,
    dataVersion: Number(getPath(lvl, 'Data/DataVersion') ?? 0) || null,
    versionName: getPath(lvl, 'Data/Version/Name') ?? null,
    randomSeed: String(getPath(lvl, 'Data/RandomSeed') ?? ''),
    dimensions: ['DIM-1', 'DIM1'].filter((d) => fs.existsSync(path.join(worldAbs, d))),
    fingerprint: levelFingerprint(buffer),
    levelDatBytes: buffer.length,
  };
}

/**
 * 发现实例内的世界根。
 * @param {string} instanceRoot
 * @param {{serverPropertiesText?: string, maxDepth?: number, includeDiscovered?: boolean}} [opts]
 */
export function discoverWorlds(instanceRoot, opts = {}) {
  const { serverPropertiesText = null, maxDepth = 3, includeDiscovered = true, excludedWorldPaths = new Set() } = opts;
  const root = fs.realpathSync(instanceRoot);
  const warnings = [];
  let primaryRel = null;
  let primaryAbs = null;
  if (serverPropertiesText != null) {
    try {
      primaryAbs = resolveWorldRoot(root, serverPropertiesText);
      primaryRel = path.relative(root, primaryAbs).split(path.sep).join('/');
    } catch (error) {
      warnings.push({ type: 'invalid-world-config', code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error) });
    }
  }
  const found = new Map(); // realpath -> record
  const scanDir = (absDir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      if (ent.name.startsWith('.') || RESERVED_DIRS.has(ent.name)) continue;
      const abs = path.join(absDir, ent.name);
      if (excludedWorldPaths.has(path.relative(root, abs).split(path.sep).join('/'))) continue;
      let real;
      try {
        real = fs.realpathSync(abs);
      } catch {
        continue;
      }
      if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
        warnings.push({ type: 'world-path-escape', path: abs });
        continue;
      }
      if (fs.existsSync(path.join(abs, 'level.dat'))) {
        found.set(real, abs);
        continue; // 世界根下的维度目录不再当世界
      }
      scanDir(abs, depth + 1);
    }
  };
  if (primaryAbs && !excludedWorldPaths.has(primaryRel) &&
      fs.existsSync(primaryAbs) && fs.existsSync(path.join(primaryAbs, 'level.dat'))) found.set(fs.realpathSync(primaryAbs), primaryAbs);
  if (includeDiscovered) scanDir(root, 0);

  const worlds = [];
  for (const [real, abs] of found) {
    try {
      assertRealPathInside(root, abs, { label: 'world' });
      const relPath = path.relative(root, abs).split(path.sep).join('/');
      const meta = readWorldMeta(abs);
      worlds.push({
        relPath,
        absPath: abs,
        kind: relPath === primaryRel ? 'primary' : 'discovered',
        levelName: meta.levelName,
        dataVersion: meta.dataVersion,
        versionName: meta.versionName,
        fingerprint: meta.fingerprint,
        dimensions: meta.dimensions,
        levelDatBytes: meta.levelDatBytes,
      });
    } catch (error) {
      warnings.push({ type: 'unreadable-world', path: abs, message: String(error?.message ?? error) });
    }
  }
  worlds.sort((a, b) => (a.kind === b.kind ? (a.relPath < b.relPath ? -1 : 1) : a.kind === 'primary' ? -1 : 1));
  return { root, primaryRelPath: primaryRel, worlds, warnings };
}

/**
 * 把发现的世界写入注册表。返回可在 UI 提示的 warnings：
 * 路径变了但 fingerprint 命中已有世界 → 提示"疑似改名/移动"，不静默共用 ID。
 * @param {{upsertWorld: Function, listWorlds: Function}} repo
 */
export function registerDiscoveredWorlds(repo, instanceId, discovered, { now = Date.now(), uuid } = {}) {
  const warnings = [...discovered.warnings];
  const registered = [];
  for (const world of discovered.worlds) {
    const existingByPath = repo.listWorlds(instanceId).find((w) => w.relPath === world.relPath);
    const sameFingerprint = repo.listWorlds(instanceId).filter((w) => (w.levelFingerprint ?? w.fingerprint) === world.fingerprint && w.relPath !== world.relPath);
    if (!existingByPath && sameFingerprint.length > 0) {
      warnings.push({
        type: 'world-renamed-suspected',
        relPath: world.relPath,
        fingerprint: world.fingerprint,
        candidates: sameFingerprint.map((w) => ({ worldId: w.id, relPath: w.relPath })),
        message: '检测到与已有世界内容指纹一致但路径不同；需用户确认是迁移还是克隆，未自动绑定。',
      });
      // 不自动注册为同一世界：保留候选，等待显式确认（避免误把两个实例/两份拷贝当同一个世界）
      continue;
    }
    const row = repo.upsertWorld({
      id: existingByPath?.id ?? uuid(),
      instanceId,
      relPath: world.relPath,
      levelName: world.levelName,
      dataVersion: world.dataVersion,
      versionName: world.versionName,
      levelFingerprint: world.fingerprint,
      kind: world.kind,
      status: 'active',
      firstSeenAtMs: existingByPath?.firstSeenAtMs ?? now,
      lastSeenAtMs: now,
    });
    registered.push({ ...world, id: row.id, firstSeenAtMs: row.firstSeenAtMs, lastSeenAtMs: row.lastSeenAtMs });
  }
  return { worlds: registered, warnings, discovered };
}

/** 计算 primary 世界相对路径（用于 SQLite 仓储没有 kind 列时仍能识别主世界）。 */
export function primaryWorldRelPath(instanceRoot, serverPropertiesText) {
  if (serverPropertiesText == null) return null;
  try {
    const abs = resolveWorldRoot(fs.realpathSync(instanceRoot), serverPropertiesText);
    return path.relative(fs.realpathSync(instanceRoot), abs).split(path.sep).join('/');
  } catch {
    return null;
  }
}

/** 读取实例的 server.properties（不存在则返回 null）。 */
export function readServerProperties(instanceRoot) {
  const file = path.join(instanceRoot, 'server.properties');
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}
