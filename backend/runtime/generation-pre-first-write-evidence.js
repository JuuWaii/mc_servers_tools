// Round76 private PRE-FIRST-WRITE generation publication evidence plan +
// deterministic validator. It is separate from the R75 post-first-write shutdown
// witness. It never starts, publishes, writes, or authorizes anything.
import { createHash } from 'node:crypto';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const PROOF_KIND = 'pre-first-write-publication';
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const MAX_FILES = 10_000;
const MAX_REL_PATH = 1024;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exact(obj, keys, label) {
  if (!isObj(obj)) fail('PREWRITE_SCHEMA_INVALID', `${label} 必须是 object`);
  for (const k of Object.keys(obj)) if (!keys.has(k)) fail('PREWRITE_SCHEMA_UNKNOWN_FIELD', `${label} 未知字段 ${k}`);
  for (const k of keys) if (!(k in obj)) fail('PREWRITE_SCHEMA_MISSING_FIELD', `${label} 缺字段 ${k}`);
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('PREWRITE_SCHEMA_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('PREWRITE_SCHEMA_INVALID', `${label} sha256 非法`); }
function int(v, label, min = 0) { if (!Number.isInteger(v) || v < min) fail('PREWRITE_SCHEMA_INVALID', `${label} 整数非法`); }
function rel(v, label) {
  if (typeof v !== 'string' || !v || v.includes('\0') || v.includes('\\') || v.startsWith('/') || v.endsWith('/') || v.includes('//')) fail('PREWRITE_SCHEMA_INVALID', `${label} rel 非 canonical`);
  if (v.split('/').some((x) => !x || x === '.' || x === '..')) fail('PREWRITE_SCHEMA_INVALID', `${label} rel 含空/./..`);
}
function rootPath(v, label) {
  if (typeof v !== 'string' || !v.startsWith('/') || v.includes('\0')) fail('PREWRITE_SCHEMA_INVALID', `${label} 非绝对`);
  if (v !== '/' && (v.endsWith('/') || v.includes('//') || path.normalize(v) !== v)) fail('PREWRITE_SCHEMA_INVALID', `${label} 非 canonical`);
}
function rootsDisjoint(a, b) { if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) fail('PREWRITE_ROOT_OVERLAP', 'old/candidate roots 不得相同/父子重叠'); }
function digestFiles(files) { return createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex'); }
function validateFiles(files, label) {
  if (!Array.isArray(files) || files.length === 0) fail('PREWRITE_CONTENT_INVALID', `${label} files 必须非空`);
  if (files.length > MAX_FILES) fail('PREWRITE_CONTENT_BOUND', `${label} 文件数超限`);
  const seen = new Set(); let total = 0; let previous = null;
  for (const f of files) {
    exact(f, new Set(['rel', 'size', 'sha256']), `${label}.file`);
    rel(f.rel, `${label}.rel`);
    if (f.rel.length > MAX_REL_PATH) fail('PREWRITE_CONTENT_BOUND', `${label} rel 长度超限`);
    int(f.size, `${label}.size`); if (f.size > MAX_FILE_BYTES) fail('PREWRITE_CONTENT_BOUND', `${label} 单文件超限`);
    sha(f.sha256, `${label}.sha256`);
    if (previous !== null && f.rel <= previous) fail('PREWRITE_CONTENT_ORDER', `${label} files 必须按 rel 严格升序`);
    previous = f.rel;
    if (seen.has(f.rel)) fail('PREWRITE_CONTENT_INVALID', `${label} 重复 rel`);
    seen.add(f.rel); total += f.size;
    if (total > MAX_TOTAL_BYTES) fail('PREWRITE_CONTENT_BOUND', `${label} 总大小超限`);
  }
}
function deepFreeze(v) { if (v && typeof v === 'object' && !Object.isFrozen(v)) { for (const k of Object.keys(v)) deepFreeze(v[k]); Object.freeze(v); } return v; }

const PLAN_INPUT_KEYS = new Set(['instanceId', 'journal', 'slots', 'lock']);
const JOURNAL_KEYS = new Set(['nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId']);
const SLOT_KEYS = new Set(['generationId', 'receiptId', 'artifactSha256', 'rootRealpath', 'dev', 'ino']);
const LOCK_KEYS = new Set(['operationId', 'purpose']);
const PLAN_KEYS = new Set(['schemaVersion', 'proofKind', 'instanceId', 'journal', 'slots', 'lock']);
const EVIDENCE_KEYS = new Set(['schemaVersion', 'proofKind', 'evidenceId', 'instanceId', 'nonce', 'lastWorld', 'old', 'candidate', 'retainedOld', 'launch', 'lock']);
const WORLD_KEYS = new Set(['worldRelPath', 'digest', 'files', 'rootRealpath', 'dev', 'ino']);
const SIDE_KEYS = new Set(['generationId', 'receiptId', 'artifactSha256', 'rootRealpath', 'dev', 'ino', 'worldDigest']);
const RETAINED_KEYS = new Set(['present', 'identityOnly', 'rootRealpath', 'dev', 'ino']);
const LAUNCH_KEYS = new Set(['state', 'candidateStarted', 'candidatePid']);

export function buildPreFirstWritePublicationPlan({ instanceId, journal, slots, lock } = {}) {
  exact({ instanceId, journal, slots, lock }, PLAN_INPUT_KEYS, 'planInput');
  uuid(instanceId, 'instanceId');
  exact(journal, JOURNAL_KEYS, 'journal');
  uuid(journal.nonce, 'journal.nonce'); uuid(journal.oldGenerationId, 'journal.oldGenerationId'); uuid(journal.newGenerationId, 'journal.newGenerationId');
  uuid(journal.oldReceiptId, 'journal.oldReceiptId'); uuid(journal.newReceiptId, 'journal.newReceiptId');
  const ids = [journal.oldGenerationId, journal.newGenerationId, journal.oldReceiptId, journal.newReceiptId, journal.nonce];
  if (new Set(ids).size !== ids.length) fail('PREWRITE_ID_COLLISION', 'journal IDs 必须 distinct');
  exact(slots, new Set(['old', 'candidate']), 'slots');
  const built = {};
  for (const side of ['old', 'candidate']) {
    exact(slots[side], SLOT_KEYS, `slots.${side}`); const s = slots[side];
    uuid(s.generationId, `slots.${side}.generationId`); uuid(s.receiptId, `slots.${side}.receiptId`); sha(s.artifactSha256, `slots.${side}.artifactSha256`);
    rootPath(s.rootRealpath, `slots.${side}.rootRealpath`); int(s.dev, `slots.${side}.dev`); int(s.ino, `slots.${side}.ino`, 1);
    if (s.generationId !== (side === 'old' ? journal.oldGenerationId : journal.newGenerationId)
      || s.receiptId !== (side === 'old' ? journal.oldReceiptId : journal.newReceiptId)) fail('PREWRITE_PLAN_IDENTITY_MISMATCH', `${side} slot 不匹配 journal`);
    built[side] = { ...s };
  }
  if (built.old.generationId === built.candidate.generationId || built.old.ino === built.candidate.ino) fail('PREWRITE_PLAN_IDENTITY_MISMATCH', 'old/candidate 必须 distinct');
  rootsDisjoint(built.old.rootRealpath, built.candidate.rootRealpath);
  exact(lock, LOCK_KEYS, 'lock');
  if (!LOCK_PURPOSES.has(lock.purpose) || typeof lock.operationId !== 'string' || !lock.operationId) fail('PREWRITE_PLAN_LOCK_INVALID', 'lock 非法');
  return deepFreeze({ schemaVersion: 1, proofKind: PROOF_KIND, instanceId, journal: { ...journal }, slots: built, lock: { ...lock } });
}

function revalidatePlan(plan) {
  exact(plan, PLAN_KEYS, 'plan');
  if (plan.schemaVersion !== 1 || plan.proofKind !== PROOF_KIND) fail('PREWRITE_SCHEMA_INVALID', 'plan proofKind/schema 非法');
  const rebuilt = buildPreFirstWritePublicationPlan({ instanceId: plan.instanceId, journal: plan.journal, slots: plan.slots, lock: plan.lock });
  if (JSON.stringify(rebuilt) !== JSON.stringify(plan)) fail('PREWRITE_PLAN_REVALIDATION_FAILED', 'plan 非 canonical');
  return plan;
}

export function validatePreFirstWritePublicationEvidence({ plan, evidence } = {}) {
  plan = revalidatePlan(plan);
  exact(evidence, EVIDENCE_KEYS, 'evidence');
  if (evidence.schemaVersion !== 1 || evidence.proofKind !== PROOF_KIND) fail('PREWRITE_SCHEMA_INVALID', 'evidence proofKind 非法');
  uuid(evidence.evidenceId, 'evidence.evidenceId'); uuid(evidence.instanceId, 'evidence.instanceId'); uuid(evidence.nonce, 'evidence.nonce');
  if (evidence.instanceId !== plan.instanceId || evidence.nonce !== plan.journal.nonce) fail('PREWRITE_IDENTITY_MISMATCH', 'instance/nonce 不匹配 plan');
  exact(evidence.lastWorld, WORLD_KEYS, 'lastWorld');
  rel(evidence.lastWorld.worldRelPath, 'lastWorld.worldRelPath'); rootPath(evidence.lastWorld.rootRealpath, 'lastWorld.root');
  int(evidence.lastWorld.dev, 'lastWorld.dev'); int(evidence.lastWorld.ino, 'lastWorld.ino', 1); sha(evidence.lastWorld.digest, 'lastWorld.digest');
  const oldSlotForWorld = plan.slots.old;
  const expectedWorldRoot = path.posix.join(oldSlotForWorld.rootRealpath, evidence.lastWorld.worldRelPath);
  if (evidence.lastWorld.rootRealpath !== expectedWorldRoot) fail('PREWRITE_WORLD_ROOT_MISMATCH', 'lastWorld.root 必须是 old-gen root + worldRelPath');
  if (evidence.lastWorld.dev !== oldSlotForWorld.dev) fail('PREWRITE_WORLD_DEVICE_MISMATCH', 'lastWorld dev 必须等于 old generation dev');
  validateFiles(evidence.lastWorld.files, 'lastWorld'); if (evidence.lastWorld.digest !== digestFiles(evidence.lastWorld.files)) fail('PREWRITE_WORLD_DIGEST_MISMATCH', 'lastWorld digest/files 不一致');
  for (const side of ['old', 'candidate']) {
    exact(evidence[side], SIDE_KEYS, `evidence.${side}`); const e = evidence[side]; const slot = plan.slots[side];
    uuid(e.generationId, `evidence.${side}.generationId`); uuid(e.receiptId, `evidence.${side}.receiptId`); sha(e.artifactSha256, `evidence.${side}.artifactSha256`);
    rootPath(e.rootRealpath, `evidence.${side}.root`); int(e.dev, `evidence.${side}.dev`); int(e.ino, `evidence.${side}.ino`, 1); sha(e.worldDigest, `evidence.${side}.worldDigest`);
    if (e.generationId !== slot.generationId || e.receiptId !== slot.receiptId || e.artifactSha256 !== slot.artifactSha256
      || e.rootRealpath !== slot.rootRealpath || e.dev !== slot.dev || e.ino !== slot.ino) fail('PREWRITE_IDENTITY_MISMATCH', `${side} 不匹配 plan`);
    if (e.worldDigest !== evidence.lastWorld.digest) fail('PREWRITE_LAST_WORLD_MISMATCH', `${side} worldDigest != lastWorld digest`);
  }
  exact(evidence.retainedOld, RETAINED_KEYS, 'retainedOld');
  if (evidence.retainedOld.present !== true || evidence.retainedOld.identityOnly !== true) fail('PREWRITE_RETAINED_OLD_UNPROVEN', 'retained old 只能是 identity-only present');
  rootPath(evidence.retainedOld.rootRealpath, 'retainedOld.root'); int(evidence.retainedOld.dev, 'retainedOld.dev'); int(evidence.retainedOld.ino, 'retainedOld.ino', 1);
  if (evidence.retainedOld.rootRealpath !== plan.slots.old.rootRealpath || evidence.retainedOld.dev !== plan.slots.old.dev || evidence.retainedOld.ino !== plan.slots.old.ino) fail('PREWRITE_RETAINED_OLD_MISMATCH', 'retained old identity 不匹配');
  exact(evidence.launch, LAUNCH_KEYS, 'launch');
  if (evidence.launch.state !== 'not-started' || evidence.launch.candidateStarted !== false || evidence.launch.candidatePid !== null) fail('PREWRITE_LAUNCH_STATE_INVALID', 'pre-first-write evidence 要求 candidate 未启动');
  exact(evidence.lock, LOCK_KEYS, 'evidence.lock');
  if (evidence.lock.operationId !== plan.lock.operationId || evidence.lock.purpose !== plan.lock.purpose) fail('PREWRITE_LOCK_MISMATCH', 'lock 不匹配 plan');
  return deepFreeze({
    schemaVersion: 1, status: 'pre_first_write_evidence_validated', proofKind: PROOF_KIND,
    instanceId: plan.instanceId, nonce: plan.journal.nonce, worldDigest: evidence.lastWorld.digest,
    retainedOld: true, launchState: 'not-started',
    authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true,
    evidence: { oldGenerationId: plan.slots.old.generationId, candidateGenerationId: plan.slots.candidate.generationId, lockOperationId: plan.lock.operationId },
  });
}
