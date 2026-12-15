// A positive list is intentional. The instance root can contain arbitrary files
// created by the server, plugins or users, including credentials and backups.
import fs from 'node:fs/promises';
import { constants, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { checkQuota } from '../storage/paths.js';
import { ApiError } from '../core/errors.js';
import { copyFileDurable, fsyncDir, writeFileDurable } from '../imports/durable.mjs';
import { parseJavaProperties } from './java-properties.js';
import { managedServerProperties } from './managed-server-properties.js';
import { initializeEulaFile } from './eula-consent.js';
import { SKELETON } from './instance-service.js';
import { MANAGED_LOADER_MANIFEST } from './managed-loader-spec.js';

const GAME_SETTINGS = new Set([
  'allow-flight', 'allow-nether', 'difficulty', 'enable-command-block', 'enforce-secure-profile',
  'entity-broadcast-range-percentage', 'force-gamemode', 'gamemode', 'generate-structures',
  'hardcore', 'hide-online-players', 'level-type', 'max-players', 'max-tick-time', 'max-world-size',
  'motd', 'network-compression-threshold', 'player-idle-timeout', 'prevent-proxy-connections',
  'pvp', 'rate-limit', 'simulation-distance', 'spawn-animals', 'spawn-monsters', 'spawn-npcs',
  'spawn-protection', 'sync-chunk-writes', 'view-distance', 'white-list', 'enforce-whitelist',
]);

function settings(props, port) {
  const lines = [];
  for (const [key, value] of props) {
    if (!GAME_SETTINGS.has(key) || value.length > 1024 || /[\x00-\x1f]/.test(value)) continue;
    lines.push(key + '=' + value.replaceAll('\\', '\\\\').replace(/^ /, '\\ '));
  }
  return managedServerProperties(port, lines.join('\n'));
}

function invalid(message = '源文件不安全或在复制期间发生了变化，请检查后重试') {
  throw new ApiError('CLONE_SOURCE_INVALID', message, { status: 409 });
}

async function stat(file, optional = false) {
  try { return await fs.lstat(file, { bigint: true }); }
  catch (error) { if (!optional || error.code !== 'ENOENT') throw error; return null; }
}
// The async inspection returns null for a missing optional path. The final
// synchronous check returns undefined for the same absence.
function stamp(s) { return s ? [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(':') : null; }

function componentRecord(id, entry) {
  const dir = entry?.kind === 'plugin' ? 'plugins' : entry?.kind === 'mod' ? 'mods' : null;
  if (!dir || !/^[\w.:+-]{1,200}$/.test(id) || id !== entry.id || !id.includes(':')
      || typeof entry.enabled !== 'boolean' || typeof entry.file !== 'string'
      || !/^[^/\\:\x00-\x1f]{1,230}\.jar$/i.test(entry.file) || entry.file.startsWith('.')
      || entry.path !== dir + '/' + entry.file + (entry.enabled ? '' : '.disabled')
      || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size < 1) {
    invalid('受管组件记录不完整或格式不支持，仅支持插件和模组 JAR');
  }
  const label = value => typeof value === 'string' && /^[\p{L}\p{N} _+.:()\-]{1,160}$/u.test(value) ? value : null;
  const pick = (obj, keys) => obj ? Object.fromEntries(keys.map(key => [key, label(obj[key])])) : null;
  return {
    id, kind: entry.kind, source: label(entry.source), project: pick(entry.project, ['id', 'slug', 'title']),
    version: label(entry.version), file: entry.file, path: entry.path, sha256: entry.sha256,
    size: entry.size, enabled: entry.enabled, unverified: entry.unverified !== false,
    descriptor: pick(entry.descriptor, ['kind', 'name', 'version', 'id', 'modId']),
    installedAt: new Date().toISOString(), history: [],
  };
}

const REGION = /^(?:(?:DIM-1|DIM1)\/)?(?:region|entities|poi)\/(?:r\.-?\d+\.-?\d+\.mca|c\.-?\d+\.-?\d+\.mcc)$/;
const PLAYER = /^(?:(?:playerdata\/[0-9a-f-]{36}\.dat)|(?:(?:advancements|stats)\/[0-9a-f-]{36}\.json))$/i;
const DATA = /^(?:(?:DIM-1|DIM1)\/)?data\/(?:raids(?:_end)?|map_\d+|idcounts|scoreboard|command_storage_minecraft|random_sequences|chunks|forcedchunks|villages(?:_end|_nether)?)\.dat$/;
const WORLD_DIR = /^(?:DIM-1|DIM1|playerdata|advancements|stats|(?:(?:DIM-1|DIM1)\/)?(?:region|entities|poi|data))$/;

export async function stageClone({ source, receipt, stage, targetId, port, copyWorld, signal, progress }) {
  const root = source.rootDir;
  const canonical = await fs.realpath(root);
  const expected = new Map();
  const files = [];
  const dirs = new Set(SKELETON);
  let count = 0;
  let totalBytes = 0;
  async function inspect(rel, directory, optional = false) {
    signal.throwIfAborted();
    const file = join(root, rel);
    const s = await stat(file, optional);
    if (s && (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n)) invalid();
    if (s && await fs.realpath(file) !== join(canonical, rel)) invalid();
    if (expected.has(file) && expected.get(file) !== stamp(s)) invalid();
    expected.set(file, stamp(s));
    return s;
  }
  async function read(rel, maxBytes) {
    const s = await inspect(rel, false, true);
    if (!s) return null;
    if (s.size > BigInt(maxBytes)) invalid();
    const handle = await fs.open(join(root, rel), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(await handle.stat({ bigint: true })) !== stamp(s)) invalid();
      return await handle.readFile('utf8');
    } finally { await handle.close(); }
  }
  async function add(rel, hash = null, size = null, sealed = false) {
    const s = await inspect(rel, false);
    if (size !== null && s.size !== BigInt(size)) invalid('核心或组件大小不符，请先修复源实例');
    totalBytes += Number(s.size);
    if (!Number.isSafeInteger(totalBytes)) invalid('复制内容过大');
    files.push({ rel, hash, sealed });
  }
  async function world(name, sub = '') {
    const dir = join(name, sub);
    if (!await inspect(dir, true, true)) {
      if (dir === 'world') invalid('源实例尚未生成世界，请选择新世界');
      return;
    }
    dirs.add(dir);
    if (!sub) {
      if (!(await inspect(join(dir, 'level.dat'), false, true))?.size) invalid('缺少完整的 level.dat，请选择新世界');
      await add(join(dir, 'level.dat'));
    }
    const handle = await fs.opendir(join(root, dir));
    for await (const child of handle) {
      signal.throwIfAborted();
      if (++count > 100000) invalid('世界文件数量超过十万，请改用存档导出');
      const rel = join(sub, child.name);
      if (WORLD_DIR.test(rel)) await world(name, rel);
      else if (REGION.test(rel) || PLAYER.test(rel) || DATA.test(rel)) await add(join(name, rel));
      else if (/^(dimensions|datapacks)$/.test(rel)) {
        await inspect(join(name, rel), true);
        const extra = await fs.opendir(join(root, name, rel));
        try { if (await extra.read()) invalid('含自定义维度或数据包，请使用新世界或存档导出'); }
        finally { await extra.close(); }
      }
    }
  }

  progress({ phase: 'inspect' });
  await inspect('', true);
  const props = parseJavaProperties(await read('server.properties', 1024 * 1024) ?? '');
  let loader;
  let display = '';
  if (source.core === 'forge' || source.core === 'neoforge') {
    if (copyWorld || !targetId || !receipt) invalid('受管加载器仅支持克隆到新世界');
    loader = await import('./loader-clone.js');
    display = await loader.planLoaderClone({ source, receipt, signal, inspect, add, dirs });
  } else if (receipt) {
    if (receipt.artifactPathRelative !== 'server/server.jar') invalid('当前核心不是单 JAR 安装');
    await inspect('server', true);
    await add('server/server.jar', receipt.artifactSha256, receipt.artifactSize);
  } else if (await inspect('server', true, true) && await inspect('server/server.jar', false, true)) {
    invalid('服务器 JAR 缺少受管凭证，请先重新准备核心');
  }
  const components = Object.create(null);
  if (await inspect('.mc-components', true, true)) {
    const text = await read('.mc-components/index.json', 4 * 1024 * 1024);
    if (text !== null) {
      const index = JSON.parse(text);
      if (index?.schemaVersion !== 1 || !index.components || typeof index.components !== 'object'
          || Array.isArray(index.components) || Object.keys(index.components).length > 2000) invalid();
      for (const [id, entry] of Object.entries(index.components)) {
        const item = componentRecord(id, entry);
        await inspect(dirname(item.path), true);
        await add(item.path, item.sha256, item.size);
        components[id] = item;
      }
      dirs.add('.mc-components');
    }
  }
  if (copyWorld) {
    if ((props.get('level-name') ?? 'world') !== 'world' || (props.get('world-container') ?? '.') !== '.') {
      invalid('仅支持默认 world 目录，请选择新世界或使用存档导出');
    }
    await world('world');
    if (['paper', 'purpur', 'folia'].includes(source.core)) {
      await world('world_nether');
      await world('world_the_end');
    }
  }
  // All selected files count, even disabled components. Use the same safety
  // margin as restores, including metadata and directory allocation overhead.
  const indexText = JSON.stringify({ schemaVersion: 1, components });
  const properties = settings(props, port);
  const required = totalBytes + Buffer.byteLength(indexText) + Buffer.byteLength(properties) + Buffer.byteLength(display)
    + (files.length + dirs.size + (loader ? 4 : 3)) * 4096;
  if (!checkQuota(stage, required).ok) {
    throw new ApiError('STORAGE_INSUFFICIENT_SPACE', '克隆所需的磁盘空间不足，请清理空间或选择新世界', { status: 507 });
  }
  for (const dir of dirs) {
    signal.throwIfAborted();
    await fs.mkdir(join(stage, dir), { mode: 0o700 });
  }
  initializeEulaFile(stage);
  await writeFileDurable(join(stage, 'server.properties'), properties, { mode: 0o600 });
  if (loader) await writeFileDurable(join(stage, '.mc-core.json'), display, { mode: 0o600 });
  if (dirs.has('.mc-components')) {
    await writeFileDurable(join(stage, '.mc-components/index.json'), indexText, { mode: 0o600 });
  }
  // The launch validator covers only the sealed runtime. Protect the
  // generated settings and independent component copies through commit too.
  function rememberTarget(rel) {
    const dest = join(stage, rel);
    const info = lstatSync(dest, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) invalid();
    expected.set(dest, stamp(info));
  }
  if (loader) {
    for (const rel of ['eula.txt', 'server.properties', '.mc-core.json']) rememberTarget(rel);
    if (dirs.has('.mc-components')) rememberTarget('.mc-components/index.json');
  }
  let core = null;
  let done = 0;
  let last = 0;
  progress({ phase: 'copy', done, total: files.length });
  for (const { rel, hash, sealed } of files) {
    await inspect(rel, false);
    const target = join(stage, rel);
    if (loader && await fs.realpath(dirname(target)) !== dirname(target)) invalid();
    const copied = await copyFileDurable(join(root, rel), target, { signal, mode: sealed ? 0o400 : 0o600 });
    if (hash && copied.sha256 !== hash) invalid('核心或组件校验失败，请先修复源实例');
    if (loader && !sealed) rememberTarget(rel);
    if (rel === 'server/server.jar' || rel === MANAGED_LOADER_MANIFEST) core = copied;
    done++;
    if (Date.now() - last > 250 || done === files.length) {
      progress({ phase: 'copy', done, total: files.length });
      last = Date.now();
    }
  }
  progress({ phase: 'verify' });
  for (const dir of [...dirs].reverse()) {
    signal.throwIfAborted();
    await fsyncDir(join(stage, dir));
  }
  await fsyncDir(stage);
  if (loader) {
    signal.throwIfAborted();
    // Small, bounded inventory only. Recheck after the last async recovery
    // gate without opening a window between the check and publication.
    return loader.verifyLoaderClone({ source, receipt, stage, targetId, copied: core, dirs, files, recheckFiles() {
      for (const [file, before] of expected) {
        if (stamp(lstatSync(file, { bigint: true, throwIfNoEntry: false })) !== before) invalid();
      }
    } });
  }
  for (const [file, before] of [...expected].reverse()) {
    signal.throwIfAborted();
    if (stamp(await stat(file, true)) !== before) invalid();
  }
  return core;
}
