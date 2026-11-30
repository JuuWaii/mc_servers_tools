// Round52 pure R11 new-instance export planning seam. It performs NO DB/FS
// writes, no copy, no start, and does not claim a stable-ID switch. All facts
// are injected read-only internal facts; HTTP is not involved.
const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOP_KEYS = new Set(['schemaVersion', 'source', 'candidate', 'target', 'existing', 'policy', 'worldMapping']);
const WORLD_KEYS = new Set(['worldId', 'relPath', 'levelFingerprint', 'dataVersion', 'versionName', 'manifestHash']);
const MAP_KEYS = new Set(['sourceWorldId', 'candidateWorldId', 'targetRelPath']);
const POLICY_KEYS = new Set(['copyDirs', 'allowVersionOrCoreChange', 'allowWorldContentChange']);
const SHA_FIELDS = ['manifestDigest', 'artifactSha256'];

function fail(code, message, details = null) {
  const error = Object.assign(new Error(message), { code });
  if (details) error.details = details;
  throw error;
}
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function exactKeys(obj, allowed, label) {
  if (!isObject(obj)) fail('EXPORT_SCHEMA_INVALID', `${label} 必须是 object`);
  for (const key of Object.keys(obj)) if (!allowed.has(key)) fail('EXPORT_SCHEMA_UNKNOWN_FIELD', `${label} 含未知字段：${key}`);
  for (const key of allowed) if (!(key in obj)) fail('EXPORT_SCHEMA_MISSING_FIELD', `${label} 缺字段：${key}`);
}
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('EXPORT_SCHEMA_INVALID', `${label} 必须是 64hex sha256`); }
function text(v, label, max = 128) {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) fail('EXPORT_SCHEMA_INVALID', `${label} 必须是非空字符串(≤${max})`);
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('EXPORT_SCHEMA_INVALID', `${label} 必须是 UUID`); }
function absPath(v, label) {
  text(v, label, 4096);
  if (!v.startsWith('/') || v.includes('\\') || /[\u0000-\u001f]/.test(v) || v.slice(1).split('/').some(part => part === '' || part === '.' || part === '..')) fail('EXPORT_SCHEMA_INVALID', `${label} 必须是规范的绝对路径`);
}
function canonicalRelPath(value, label, { asciiOnly = false } = {}) {
  text(value, label, 512);
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/') || value.endsWith('/') || value.includes('//')) {
    fail('EXPORT_PATH_NOT_CANONICAL', `${label} 必须 canonical 相对路径`);
  }
  const parts = value.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) fail('EXPORT_PATH_NOT_CANONICAL', `${label} 含空/./.. 段`);
  if (asciiOnly && parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part))) fail('EXPORT_WORLD_TARGET_ASCII', `${label} 必须 ASCII 安全段`);
  return parts.join('/');
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function validateWorlds(list, label) {
  if (!Array.isArray(list) || list.length === 0) fail('EXPORT_WORLD_INVENTORY_INVALID', `${label} 必须非空数组`);
  const ids = new Set();
  const rels = new Set();
  for (const w of list) {
    exactKeys(w, WORLD_KEYS, `${label} world`);
    uuid(w.worldId, `${label}.worldId`);
    canonicalRelPath(w.relPath, `${label}.relPath`);
    text(w.levelFingerprint, `${label}.levelFingerprint`, 256);
    if (!Number.isInteger(w.dataVersion) || w.dataVersion < 0) fail('EXPORT_WORLD_INVENTORY_INVALID', `${label}.dataVersion 不合法`);
    text(w.versionName, `${label}.versionName`, 64);
    sha(w.manifestHash, `${label}.manifestHash`);
    if (ids.has(w.worldId)) fail('EXPORT_WORLD_INVENTORY_INVALID', `${label} 重复 worldId`);
    const relKey = w.relPath.normalize('NFC').toLowerCase();
    if ([...rels].some(prior => relKey === prior || relKey.startsWith(`${prior}/`) || prior.startsWith(`${relKey}/`))) {
      fail('EXPORT_WORLD_INVENTORY_COLLISION', `${label} relPath 大小写、Unicode 或父子路径冲突`);
    }
    ids.add(w.worldId); rels.add(relKey);
  }
  return ids;
}

export function buildNewInstanceExportPlan(input) {
  exactKeys(input, TOP_KEYS, 'plan');
  if (input.schemaVersion !== 1) fail('EXPORT_SCHEMA_INVALID', 'schemaVersion 必须为 1');

  exactKeys(input.source, new Set(['instanceId', 'state', 'rootRealpath', 'mcVersion', 'core', 'port', 'receiptId', 'process', 'listeners', 'manifestDigest', 'worlds']), 'source');
  exactKeys(input.candidate, new Set(['generationId', 'rootRealpath', 'mcVersion', 'core', 'manifestDigest', 'artifactSha256', 'artifactSize', 'worlds']), 'candidate');
  exactKeys(input.target, new Set(['newInstanceId', 'name', 'port', 'worlds']), 'target');
  exactKeys(input.existing, new Set(['instanceIds', 'ports']), 'existing');
  exactKeys(input.policy, POLICY_KEYS, 'policy');
  if (!Array.isArray(input.policy.copyDirs) || input.policy.copyDirs.length === 0) fail('EXPORT_SCHEMA_INVALID', 'policy.copyDirs 必须非空');
  const copyDirs = new Set(input.policy.copyDirs);
  for (const d of copyDirs) {
    if (!['world', 'config', 'plugins', 'mods', 'libraries'].includes(d)) fail('EXPORT_POLICY_INVALID', `copyDirs 不允许：${d}`);
  }
  if (typeof input.policy.allowVersionOrCoreChange !== 'boolean' || typeof input.policy.allowWorldContentChange !== 'boolean') fail('EXPORT_SCHEMA_INVALID', 'policy allow* 必须是 boolean');

  const s = input.source, c = input.candidate, t = input.target, e = input.existing;
  uuid(s.instanceId, 'source.instanceId'); uuid(c.generationId, 'candidate.generationId'); uuid(t.newInstanceId, 'target.newInstanceId');
  if (s.instanceId === t.newInstanceId) fail('EXPORT_TARGET_ID_OVERLAP', 'target newInstanceId 不能等于 source stable ID');
  if (s.state !== 'stopped') fail('EXPORT_SOURCE_NOT_STOPPED', 'source 必须 stopped');
  if (s.process !== null) fail('EXPORT_SOURCE_PROCESS_PRESENT', 'source 不得有 process facts');
  if (!Array.isArray(s.listeners) || s.listeners.length !== 0) fail('EXPORT_SOURCE_LISTENER_PRESENT', 'source 不得有 listener facts');
  absPath(s.rootRealpath, 'source.rootRealpath'); absPath(c.rootRealpath, 'candidate.rootRealpath');
  text(s.mcVersion, 'source.mcVersion', 64); text(s.core, 'source.core', 64);
  text(c.mcVersion, 'candidate.mcVersion', 64); text(c.core, 'candidate.core', 64);
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) fail('EXPORT_SCHEMA_INVALID', 'source.port 不合法');
  text(s.receiptId, 'source.receiptId', 128);
  sha(s.manifestDigest, 'source.manifestDigest'); sha(c.manifestDigest, 'candidate.manifestDigest');
  sha(c.artifactSha256, 'candidate.artifactSha256');
  if (!Number.isInteger(c.artifactSize) || c.artifactSize <= 0) fail('EXPORT_SCHEMA_INVALID', 'candidate.artifactSize 不合法');
  text(t.name, 'target.name', 128);
  if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535) fail('EXPORT_SCHEMA_INVALID', 'target.port 不合法');
  if (!Array.isArray(e.instanceIds) || !Array.isArray(e.ports)) fail('EXPORT_SCHEMA_INVALID', 'existing instanceIds/ports 必须是数组');
  for (const id of e.instanceIds) uuid(id, 'existing.instanceId');
  for (const p of e.ports) if (!Number.isInteger(p) || p < 1 || p > 65535) fail('EXPORT_SCHEMA_INVALID', 'existing.port 不合法');
  const existingIds = new Set(e.instanceIds);
  const existingPorts = new Set(e.ports);
  if (!existingIds.has(s.instanceId)) fail('EXPORT_SOURCE_NOT_FOUND', 'source stable ID 不在 existing instanceIds');
  if (existingIds.has(t.newInstanceId)) fail('EXPORT_TARGET_ID_OVERLAP', 'target newInstanceId 已存在');
  if (existingPorts.has(t.port)) fail('EXPORT_TARGET_PORT_BUSY', 'target port 已存在');
  if (s.port === t.port) fail('EXPORT_TARGET_PORT_BUSY', 'target port 不能等于 source port');

  const sourceWorldIds = validateWorlds(s.worlds, 'source.worlds');
  const candidateWorldIds = validateWorlds(c.worlds, 'candidate.worlds');
  if (!Array.isArray(t.worlds) || t.worlds.length !== 0) fail('EXPORT_TARGET_WORLD_NOT_EMPTY', 'target new instance 必须无 world');
  // Explicit world mapping is part of source/candidate contract, not inferred.
  const mapping = input.worldMapping;
  if (!Array.isArray(mapping) || mapping.length === 0) fail('EXPORT_WORLD_MAPPING_REQUIRED', '必须显式 worldMapping');
  const mappedSource = new Set(), mappedCandidate = new Set(), mappedTargets = new Set();
  for (const m of mapping) {
    exactKeys(m, MAP_KEYS, 'worldMapping');
    uuid(m.sourceWorldId, 'worldMapping.sourceWorldId');
    uuid(m.candidateWorldId, 'worldMapping.candidateWorldId');
    canonicalRelPath(m.targetRelPath, 'worldMapping.targetRelPath', { asciiOnly: true });
    const targetParts = m.targetRelPath.split('/');
    const RESERVED_ROOT = new Set(['server', 'plugins', 'mods', 'config', 'libraries', 'logs', 'cache', 'tmp', 'backups', 'eula.txt', '.mc-core.json', 'server.properties', 'owner.json']);
    if (targetParts.length < 2 || targetParts[0] !== 'worlds') fail('EXPORT_WORLD_TARGET_NAMESPACE', 'targetRelPath 必须在专用 worlds/ 命名空间下');
    if (RESERVED_ROOT.has(targetParts[1].toLowerCase())) fail('EXPORT_WORLD_TARGET_RESERVED', 'targetRelPath 与保留名冲突');
    if (!sourceWorldIds.has(m.sourceWorldId) || !candidateWorldIds.has(m.candidateWorldId)) fail('EXPORT_WORLD_MAPPING_UNKNOWN', 'worldMapping 引用不存在的 world');
    if (mappedSource.has(m.sourceWorldId) || mappedCandidate.has(m.candidateWorldId) || mappedTargets.has(m.targetRelPath)) fail('EXPORT_WORLD_MAPPING_DUPLICATE', 'worldMapping 重复');
    mappedSource.add(m.sourceWorldId); mappedCandidate.add(m.candidateWorldId); mappedTargets.add(m.targetRelPath);
  }
  if (mappedSource.size !== sourceWorldIds.size || mappedCandidate.size !== candidateWorldIds.size) fail('EXPORT_WORLD_MAPPING_INCOMPLETE', 'worldMapping 必须 exact 覆盖 source/candidate worlds');

  const targets = mapping.map((m) => m.targetRelPath);
  for (let i = 0; i < targets.length; i++) {
    const key = targets[i].normalize('NFC').toLowerCase();
    for (let j = i + 1; j < targets.length; j++) {
      const other = targets[j].normalize('NFC').toLowerCase();
      if (key === other) fail('EXPORT_WORLD_TARGET_COLLISION', 'targetRelPath case/unicode 重复');
      if (key.startsWith(`${other}/`) || other.startsWith(`${key}/`)) fail('EXPORT_WORLD_TARGET_OVERLAP', 'targetRelPath parent/child 重叠');
    }
  }
  if (mapping.length > 0 && !copyDirs.has('world')) fail('EXPORT_COPY_DIR_WORLD_REQUIRED', '非空 worldMapping 时 policy.copyDirs 必须包含 world');
  const sameVersion = s.mcVersion === c.mcVersion;
  const sameCore = s.core === c.core;
  if ((!sameVersion || !sameCore) && input.policy.allowVersionOrCoreChange !== true) {
    fail('EXPORT_VERSION_OR_CORE_CHANGE_NOT_ALLOWED', '版本/core 变化需显式 allowVersionOrCoreChange');
  }
  for (const m of mapping) {
    const sw = s.worlds.find((w) => w.worldId === m.sourceWorldId);
    const cw = c.worlds.find((w) => w.worldId === m.candidateWorldId);
    if (sameVersion && sw.manifestHash !== cw.manifestHash && input.policy.allowWorldContentChange !== true) {
      fail('EXPORT_WORLD_CONTENT_MISMATCH', '同版本 world content hash 不一致；需显式 allowWorldContentChange');
    }
  }

  const warnings = [];
  if (!sameVersion || !sameCore) warnings.push('TARGET_VERSION_OR_CORE_DIFFERS: 不执行 world 转换，首启由目标核心处理');
  if (sameVersion && mapping.some((m) => s.worlds.find((w) => w.worldId === m.sourceWorldId).manifestHash !== c.worlds.find((w) => w.worldId === m.candidateWorldId).manifestHash)) {
    warnings.push('WORLD_CONTENT_CHANGED_EXPLICITLY');
  }
  const exportedWorlds = mapping.map((m) => {
    const cw = c.worlds.find((w) => w.worldId === m.candidateWorldId);
    return { relPath: m.targetRelPath, worldId: cw.worldId, manifestHash: cw.manifestHash, levelFingerprint: cw.levelFingerprint, versionName: cw.versionName };
  });
  const plan = {
    schemaVersion: 1,
    status: 'planned',
    operation: 'new-instance-export',
    source: { instanceId: s.instanceId, rootRealpath: s.rootRealpath, manifestDigest: s.manifestDigest, receiptId: s.receiptId, port: s.port },
    candidate: { generationId: c.generationId, rootRealpath: c.rootRealpath, manifestDigest: c.manifestDigest, artifactSha256: c.artifactSha256 },
    target: { newInstanceId: t.newInstanceId, name: t.name, port: t.port, mcVersion: c.mcVersion, core: c.core, worlds: exportedWorlds },
    copyPlan: {
      server: 'server/server.jar',
      worlds: exportedWorlds.map((w) => w.relPath),
      dirs: [...copyDirs].filter((d) => d !== 'world'),
      forbidden: ['eula.txt', '.mc-core.json', 'logs', 'cache', 'tmp', 'backups', 'owner.json'],
    },
    worldMapping: mapping.map((m) => ({ ...m })),
    r11: { stableIdSwitch: false, promote: false, sourceMutation: false },
    noWrites: true,
    warnings,
  };
  return deepFreeze(plan);
}
