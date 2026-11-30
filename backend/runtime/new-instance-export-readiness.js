// Round61 formal READ-ONLY pre-publication readiness for a verified staged new
// instance. It does not write DB/FS, copy, publish, launch, or claim stable-ID
// switch. It re-inspects the staged tree and injected target reservation facts.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const SHA_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 32;
const MAX_REL_PATH = 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const FORBIDDEN_SEGMENTS = new Set(['eula.txt', '.mc-core.json', 'owner.json', 'logs', 'cache', 'tmp', 'backups', 'snapshots']);

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function canonicalAbs(p, label) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || path.normalize(p) !== p || p.includes('\0')) fail('EXPORT_READINESS_PATH_INVALID', `${label} 必须是 canonical 绝对路径`);
  return p;
}
function canonicalRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')
    || rel.startsWith('/') || rel.endsWith('/') || rel.includes('//')) return null;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return rel;
}
function digest(files, dirs) { return createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files, dirs })).digest('hex'); }
async function readOwner(stageRoot) {
  const file = path.join(stageRoot, 'stage-owner.json');
  let h = null;
  try {
    const lst = await fsp.lstat(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1 || lst.size <= 0 || lst.size > 4096) return null;
    h = await fsp.open(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = await h.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== lst.size) return null;
    const buf = Buffer.allocUnsafe(st.size); let pos = 0;
    while (pos < st.size) { const { bytesRead } = await h.read(buf, pos, st.size - pos, pos); if (bytesRead <= 0) return null; pos += bytesRead; }
    const post = await h.stat();
    if (post.dev !== st.dev || post.ino !== st.ino || post.size !== st.size) return null;
    return JSON.parse(buf.toString('utf8'));
  } catch { return null; }
  finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}

function validatePlan(plan) {
  if (!plan || plan.status !== 'planned' || plan.operation !== 'new-instance-export') fail('EXPORT_READINESS_PLAN_INVALID', 'plan 不是 planned new-instance-export');
  if (plan.noWrites !== true || !plan.r11 || plan.r11.stableIdSwitch !== false || plan.r11.promote !== false || plan.r11.sourceMutation !== false) fail('EXPORT_READINESS_PLAN_INVALID', 'plan 声称写入/stable-ID switch/promote');
  if (!plan.source || !SHA_RE.test(String(plan.source.manifestDigest))) fail('EXPORT_READINESS_PLAN_INVALID', 'plan source manifestDigest 非法');
  if (!plan.candidate || !SHA_RE.test(String(plan.candidate.manifestDigest))) fail('EXPORT_READINESS_PLAN_INVALID', 'plan candidate manifestDigest 非法');
  if (!plan.target || !plan.target.newInstanceId || !Number.isInteger(plan.target.port)) fail('EXPORT_READINESS_PLAN_INVALID', 'plan target 非法');
  if (!plan.copyPlan || !Array.isArray(plan.copyPlan.forbidden)) fail('EXPORT_READINESS_PLAN_INVALID', 'plan forbidden 缺失');
  for (const required of ['eula.txt', '.mc-core.json', 'owner.json', 'logs', 'cache', 'tmp', 'backups']) {
    if (!plan.copyPlan.forbidden.includes(required)) fail('EXPORT_READINESS_PLAN_INVALID', `plan forbidden 缺少：${required}`);
  }
  if (!Array.isArray(plan.worldMapping) || plan.worldMapping.length === 0) fail('EXPORT_READINESS_PLAN_INVALID', 'plan worldMapping 缺失');
  return plan;
}

function validateStage(stage, plan) {
  if (!stage || stage.status !== 'staged_verified') fail('EXPORT_READINESS_STAGE_INVALID', 'stage 不是 staged_verified');
  if (stage.noPublish !== true || stage.noDb !== true || stage.noLaunch !== true) fail('EXPORT_READINESS_STAGE_INVALID', 'stage 声明 publish/db/launch');
  canonicalAbs(stage.stageRoot, 'stage.stageRoot'); canonicalAbs(stage.sourceRoot, 'stage.sourceRoot');
  if (stage.manifestDigest !== plan.candidate.manifestDigest) fail('EXPORT_READINESS_STAGE_INVALID', 'stage manifestDigest 与 plan candidate 不一致');
  // Stage is the candidate generation; sourceRoot must be exactly the candidate,
  // never the old stable source (unless a future planner explicitly asserts same).
  if (stage.sourceRoot !== plan.candidate.rootRealpath) fail('EXPORT_READINESS_STAGE_INVALID', 'stage sourceRoot 必须 exact 等于 plan.candidate.rootRealpath');
  if (!Number.isInteger(stage.fileCount) || !Number.isInteger(stage.dirCount) || !Number.isInteger(stage.totalBytes)) fail('EXPORT_READINESS_STAGE_INVALID', 'stage count 非法');
}

function validateReservation(reservation, plan) {
  if (!reservation || typeof reservation !== 'object') fail('EXPORT_READINESS_TARGET_NOT_RESERVED', 'target reservation 缺失');
  if (reservation.newInstanceId !== plan.target.newInstanceId) fail('EXPORT_READINESS_TARGET_NOT_RESERVED', 'target ID 与 plan 不一致');
  if (reservation.port !== plan.target.port) fail('EXPORT_READINESS_TARGET_NOT_RESERVED', 'target port 与 plan 不一致');
  if (!Number.isInteger(reservation.sourcePort) || reservation.sourcePort < 1 || reservation.sourcePort > 65535) fail('EXPORT_READINESS_TARGET_NOT_RESERVED', 'target reservation.sourcePort 非法');
  if (reservation.sourcePort !== plan.source.port) fail('EXPORT_READINESS_TARGET_NOT_RESERVED', 'sourcePort 与已检查的 plan.source.port 不一致');
  if (reservation.sourcePort === plan.target.port) fail('EXPORT_READINESS_TARGET_PORT_CONFLICT', 'target port 不能等于 source port');
  if (reservation.rootAbsent !== true || reservation.receiptAbsent !== true || reservation.processAbsent !== true) fail('EXPORT_READINESS_TARGET_NOT_RESERVED', 'target 未保持 absent/receipt/process 空');
  if (!Array.isArray(reservation.existingInstanceIds) || !Array.isArray(reservation.existingPorts)) fail('EXPORT_READINESS_TARGET_NOT_RESERVED', 'existing facts 非法');
  if (reservation.existingInstanceIds.includes(plan.target.newInstanceId)) fail('EXPORT_READINESS_TARGET_OVERLAP', 'target ID 已存在');
  if (plan.source.instanceId === plan.target.newInstanceId) fail('EXPORT_READINESS_TARGET_OVERLAP', 'target 等于 source');
  if (reservation.existingPorts.includes(plan.target.port)) fail('EXPORT_READINESS_TARGET_PORT_CONFLICT', 'target port 已存在');
  if (!reservation.worldInventoryEmpty) fail('EXPORT_READINESS_TARGET_WORLD_NOT_EMPTY', 'target world inventory 必须空');
  return reservation;
}

async function inspectStage(stage, plan) {
  const root = stage.stageRoot;
  const lst = await fsp.lstat(root);
  if (!lst.isDirectory() || lst.isSymbolicLink() || (lst.mode & 0o7777) !== 0o555) fail('EXPORT_READINESS_STAGE_UNSAFE', 'stageRoot 必须是真实 0555 目录');
  if ((await fsp.realpath(root)) !== root) fail('EXPORT_READINESS_STAGE_UNSAFE', 'stageRoot 非 canonical');
  const owner = await readOwner(root);
  if (!owner || owner.owner !== 'round57-export-stage/1' || owner.stageRoot !== root) fail('EXPORT_READINESS_STAGE_UNSAFE', 'stage owner marker 不安全');
  const files = [], dirs = [];
  let entryCount = 0;
  let totalBytes = 0;
  const walk = async (dir, relDir, depth) => {
    if (depth > MAX_DEPTH) fail('EXPORT_READINESS_STAGE_TREE_MISMATCH', 'stage 深度超限');
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entryCount += entries.length;
    if (entryCount > MAX_ENTRIES) fail('EXPORT_READINESS_STAGE_TREE_MISMATCH', 'stage 条目超限');
    for (const ent of entries) {
      if (relDir === '' && ent.name === 'stage-owner.json') continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (rel.length > MAX_REL_PATH) fail('EXPORT_READINESS_STAGE_TREE_MISMATCH', 'stage relPath 超限');
      const abs = path.join(dir, ent.name);
      if (!canonicalRel(rel)) fail('EXPORT_READINESS_STAGE_UNSAFE', `stage rel 非 canonical：${rel}`);
      const parts = rel.split('/');
      if (parts.some((seg) => FORBIDDEN_SEGMENTS.has(seg))) fail('EXPORT_READINESS_FORBIDDEN', `stage 含 forbidden 文件：${rel}`);
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail('EXPORT_READINESS_STAGE_UNSAFE', `stage 含 symlink/非普通文件：${rel}`);
      if (st.isDirectory()) {
        if ((st.mode & 0o777) !== 0o555) fail('EXPORT_READINESS_STAGE_UNSAFE', `stage dir 必须 exact 0555：${rel}`);
        dirs.push({ rel }); await walk(abs, rel, depth + 1);
      } else {
        if (st.nlink !== 1 || st.size > MAX_FILE_BYTES || (st.mode & 0o777) !== 0o444) fail('EXPORT_READINESS_STAGE_UNSAFE', `stage file mode/nlink 不安全：${rel}`);
        totalBytes += st.size;
        if (totalBytes > MAX_TOTAL_BYTES) fail('EXPORT_READINESS_STAGE_TREE_MISMATCH', 'stage 总大小超限');
        const h = await fsp.open(abs, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        try {
          const fst = await h.stat();
          if (!fst.isFile() || fst.nlink !== 1 || fst.dev !== st.dev || fst.ino !== st.ino || fst.size !== st.size) fail('EXPORT_READINESS_STAGE_UNSAFE', `stage file fstat dev/ino/size 不一致：${rel}`);
          const hash = createHash('sha256'); const buf = Buffer.allocUnsafe(1 << 20); let pos = 0;
          while (pos < fst.size) { const { bytesRead } = await h.read(buf, 0, Math.min(buf.length, fst.size - pos), pos); if (bytesRead <= 0) fail('EXPORT_READINESS_STAGE_TREE_MISMATCH', 'stage 读取 EOF'); hash.update(buf.subarray(0, bytesRead)); pos += bytesRead; }
          files.push({ rel, size: fst.size, sha256: hash.digest('hex') });
        } finally { try { await h.close(); } catch { /* ignore */ } }
      }
    }
  };
  await walk(root, '', 0);
  files.sort((a, b) => a.rel < b.rel ? -1 : 1); dirs.sort((a, b) => a.rel < b.rel ? -1 : 1);
  const actualDigest = digest(files, dirs);
  if (actualDigest !== plan.candidate.manifestDigest || files.length !== stage.fileCount || dirs.length !== stage.dirCount || totalBytes !== stage.totalBytes) fail('EXPORT_READINESS_STAGE_TREE_MISMATCH', 'stage tree 与 plan/stage facts 不一致');
  return { files, dirs, manifestDigest: actualDigest, owner };
}

export async function assessNewInstanceExportReadiness({ plan, stage, targetReservation } = {}) {
  const validPlan = validatePlan(plan);
  validateStage(stage, validPlan);
  validateReservation(targetReservation, validPlan);
  const inspected = await inspectStage(stage, validPlan);
  return Object.freeze({
    status: 'preflight_verified',
    publicationAuthorized: false,
    target: { ...validPlan.target },
    stage: { stageRoot: stage.stageRoot, manifestDigest: inspected.manifestDigest, fileCount: inspected.files.length, dirCount: inspected.dirs.length },
    sourceManifestDigest: validPlan.source.manifestDigest,
    targetReservation: { newInstanceId: targetReservation.newInstanceId, port: targetReservation.port },
    noWrites: true,
    noDb: true,
    noHttp: true,
    noLaunch: true,
    r11: { stableIdSwitch: false, promote: false, sourceMutation: false },
    checks: ['plan_schema', 'stage_provenance', 'stage_tree', 'forbidden_files', 'target_reservation', 'no_publication_authorization'],
  });
}
