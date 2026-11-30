// R91 private READ-ONLY managed whole-tree generation layout resolver. It never
// creates/moves/deletes anything and is not wired to HTTP/start/Gate. It derives
// the exact instance/retained/candidate roots from authoritative DB + canonical
// manager dataDir, rejects custom/aliased/overlapping/unowned paths, and requires
// an exact live lease, same device, stopped/crashed instance and no process row.
import fs from 'node:fs';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const INSTANCE_STATES = new Set(['stopped', 'crashed']);
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('LAYOUT_LOCK_REQUIRED', '需要活 lease');
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('LAYOUT_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) {
    fail('LAYOUT_LOCK_MISMATCH', `${phase} lease 与 lock facts 不一致`);
  }
}
function canonicalDir(dir, code) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail(code, '必须是 canonical 真实目录');
  return st;
}
function nearestExistingAncestor(target, dataDir) {
  let cur = target;
  while (true) {
    try { const st = fs.lstatSync(cur); return { path: cur, st }; } catch (e) {
      if (e.code !== 'ENOENT') fail('LAYOUT_PATH_UNSAFE', '路径不可读');
      if (cur === dataDir) fail('LAYOUT_PATH_UNSAFE', 'manager root 不存在');
      cur = path.dirname(cur);
      if (!cur.startsWith(`${dataDir}${path.sep}`) && cur !== dataDir) fail('LAYOUT_PATH_UNSAFE', '路径逃逸 manager root');
      if (cur === path.dirname(cur)) fail('LAYOUT_PATH_UNSAFE', '无可用祖先');
    }
  }
}
function assertOwnedAncestors(target, dataDir) {
  // Walk existing ancestors from dataDir down to the nearest ancestor; every
  // existing component must be a canonical real directory (no symlink/case alias).
  const cur = nearestExistingAncestor(target, dataDir);
  const rel = path.relative(dataDir, cur.path);
  if (rel.startsWith('..') || path.isAbsolute(rel)) fail('LAYOUT_PATH_UNSAFE', '路径不在 manager root');
  let walk = dataDir;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    walk = path.join(walk, part);
    const st = fs.lstatSync(walk);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(walk) !== walk) fail('LAYOUT_PATH_UNSAFE', '祖先非 canonical/受管目录');
  }
  return cur;
}
function overlapCaseAware(a, b, label) {
  const al = a.toLowerCase(); const bl = b.toLowerCase();
  if (al === bl || al.startsWith(`${bl}${path.sep}`) || bl.startsWith(`${al}${path.sep}`)) fail('LAYOUT_PATH_OVERLAP', `${label} 重叠/仅大小写不同`);
}
function ensureAbsent(target) {
  try { fs.lstatSync(target); fail('LAYOUT_RETAINED_PRESENT', 'reserved retained path 已存在'); }
  catch (e) { if (e.code !== 'ENOENT') fail('LAYOUT_RETAINED_PRESENT', 'reserved retained path 状态不可证'); }
}
function closestExistingDevice(target, dataDir) { return nearestExistingAncestor(target, dataDir).st.dev; }

export function resolveGenerationManagedLayout({ db, dataDir, instanceId, nonce, locks, lockToken, lock } = {}) {
  if (!db || typeof db.prepare !== 'function') fail('LAYOUT_DB_REQUIRED', '需要 SQLite db');
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir || dataDir.includes('\0')) fail('LAYOUT_DATA_DIR_UNSAFE', 'manager dataDir 必须 canonical 绝对路径');
  if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) fail('LAYOUT_INPUT_INVALID', 'instanceId 必须是 UUID');
  if (typeof nonce !== 'string' || !UUID_RE.test(nonce)) fail('LAYOUT_INPUT_INVALID', 'nonce 必须是 UUID');
  if (!lock || !LOCK_PURPOSES.has(lock.purpose) || typeof lock.operationId !== 'string' || !lock.operationId) fail('LAYOUT_LOCK_FACTS_INVALID', 'lock facts 非法');
  const dataSt = canonicalDir(dataDir, 'LAYOUT_DATA_DIR_UNSAFE');
  const row = db.prepare('SELECT id, root_dir, state, deleted_at_ms FROM instance WHERE id=? LIMIT 1').get(instanceId);
  if (!row) fail('LAYOUT_INSTANCE_NOT_FOUND', 'instance 不存在');
  if (row.deleted_at_ms !== null) fail('LAYOUT_INSTANCE_STATE_INVALID', 'instance 已删除');
  if (!INSTANCE_STATES.has(row.state)) fail('LAYOUT_INSTANCE_STATE_INVALID', 'instance 必须 stopped/crashed');
  const proc = db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(instanceId).c;
  if (proc !== 0) fail('LAYOUT_PROCESS_PRESENT', 'instance 仍有 process row');
  if (typeof row.root_dir !== 'string' || path.normalize(row.root_dir) !== row.root_dir || !path.isAbsolute(row.root_dir)) fail('LAYOUT_ROOT_CUSTOM', 'DB root_dir 非 canonical');
  const instanceRoot = path.join(dataDir, 'instances', instanceId);
  if (row.root_dir !== instanceRoot) fail('LAYOUT_ROOT_CUSTOM', 'instance root 必须等于 manager 默认实例根');
  const retainedOldRoot = path.join(dataDir, 'generations', instanceId, `old-${nonce}`);
  const candidateRoot = path.join(dataDir, 'generation-staging', instanceId, nonce);
  for (const p of [retainedOldRoot, candidateRoot]) if (!p.startsWith(`${dataDir}${path.sep}`)) fail('LAYOUT_PATH_UNSAFE', '路径逃逸 manager root');
  overlapCaseAware(instanceRoot, retainedOldRoot, 'instance/retained');
  overlapCaseAware(instanceRoot, candidateRoot, 'instance/candidate');
  overlapCaseAware(retainedOldRoot, candidateRoot, 'retained/candidate');
  assertLease(locks, instanceId, lockToken, lock, 'before');
  const instanceSt = canonicalDir(instanceRoot, 'LAYOUT_PATH_UNSAFE');
  if (instanceRoot.toLowerCase() !== row.root_dir.toLowerCase()) fail('LAYOUT_ROOT_CUSTOM', 'DB root 仅大小写不同');
  if (instanceSt.dev !== dataSt.dev) fail('LAYOUT_DEVICE_MISMATCH', 'instance root 与 manager root 不同 device');
  const candidateAncestor = assertOwnedAncestors(candidateRoot, dataDir);
  const retainedAncestor = assertOwnedAncestors(retainedOldRoot, dataDir);
  // Retained path must be absent; no mkdir/no reservation.
  ensureAbsent(retainedOldRoot);
  if (candidateAncestor.st.dev !== dataSt.dev || retainedAncestor.st.dev !== dataSt.dev) fail('LAYOUT_DEVICE_MISMATCH', 'generated roots 与 manager root 不同 device');
  assertLease(locks, instanceId, lockToken, lock, 'after');
  return Object.freeze({
    schemaVersion: 1,
    status: 'managed_layout_resolved',
    instanceId, nonce,
    roots: Object.freeze({
      instanceRoot, retainedOldRoot, candidateRoot,
      instanceDev: instanceSt.dev, retainedParentDev: retainedAncestor.st.dev, candidateParentDev: candidateAncestor.st.dev,
    }),
    instanceRootPresent: true,
    retainedPathAbsent: true,
    candidatePathPresent: fs.existsSync(candidateRoot),
    noMkdir: true,
    noWrites: true,
    lock: Object.freeze({ operationId: lock.operationId, purpose: lock.purpose }),
    dataDirDev: dataSt.dev,
  });
}
