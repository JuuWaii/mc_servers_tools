// Round75 private durable generation-witness plan/schema + deterministic
// validator. Pure: no FS/DB/HTTP/launch, never authorizes start/publication.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const SLOTS = new Set(['old', 'new']);
const PHASES = new Set(['post-first-write-quiesced']);
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const PROOF_KIND = 'post-first-write-shutdown';
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exact(obj, keys, label) {
  if (!isObj(obj)) fail('WITNESS_SCHEMA_INVALID', `${label} 必须是 object`);
  for (const k of Object.keys(obj)) if (!keys.has(k)) fail('WITNESS_SCHEMA_UNKNOWN_FIELD', `${label} 未知字段 ${k}`);
  for (const k of keys) if (!(k in obj)) fail('WITNESS_SCHEMA_MISSING_FIELD', `${label} 缺字段 ${k}`);
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('WITNESS_SCHEMA_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('WITNESS_SCHEMA_INVALID', `${label} sha256 非法`); }
function int(v, label, min = 0) { if (!Number.isInteger(v) || v < min) fail('WITNESS_SCHEMA_INVALID', `${label} 整数非法`); }
function rel(v, label) {
  if (typeof v !== 'string' || !v || v.includes('\0') || v.includes('\\') || v.startsWith('/') || v.endsWith('/') || v.includes('//')) fail('WITNESS_SCHEMA_INVALID', `${label} rel 非 canonical`);
  if (v.split('/').some((p) => !p || p === '.' || p === '..')) fail('WITNESS_SCHEMA_INVALID', `${label} rel 含空/./..`);
}
function abs(v, label) {
  if (typeof v !== 'string' || !v.startsWith('/') || v.includes('\0')) fail('WITNESS_SCHEMA_INVALID', `${label} 非绝对路径`);
  if (v !== '/' && v.endsWith('/')) fail('WITNESS_SCHEMA_INVALID', `${label} 不得有尾斜杠`);
  if (v.includes('//') || path.normalize(v) !== v) fail('WITNESS_SCHEMA_INVALID', `${label} 非 canonical/含 . 或 ..`);
}
function rootsDisjoint(a, b) {
  if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) fail('WITNESS_ROOT_OVERLAP', 'old/new root 不得相同/父子重叠');
}
function deepFreeze(v) { if (v && typeof v === 'object' && !Object.isFrozen(v)) { for (const k of Object.keys(v)) deepFreeze(v[k]); Object.freeze(v); } return v; }
function digest(files) { return createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex'); }
import { createHash } from 'node:crypto';
import path from 'node:path';

const PLAN_KEYS = new Set(['schemaVersion', 'instanceId', 'journal', 'slots', 'lock']);
const JOURNAL_KEYS = new Set(['nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId']);
const SLOT_KEYS = new Set(['generationId', 'receiptId', 'artifactSha256', 'rootRealpath', 'dev', 'ino']);
const LOCK_KEYS = new Set(['operationId', 'purpose']);
const WITNESS_KEYS = new Set(['schemaVersion', 'witnessId', 'instanceId', 'nonce', 'side', 'generationId', 'receiptId', 'artifactSha256', 'rootRealpath', 'dev', 'ino', 'snapshotPhase', 'worldWritten', 'quiesced', 'capturedAtMs', 'files', 'contentDigest', 'lock']);
const WITNESS_LOCK_KEYS = new Set(['operationId', 'purpose']);

export function buildGenerationWitnessPlan({ instanceId, journal, slots, lock } = {}) {
  exact({ instanceId, journal, slots, lock }, new Set(['instanceId', 'journal', 'slots', 'lock']), 'planInput');
  uuid(instanceId, 'instanceId');
  exact(journal, JOURNAL_KEYS, 'journal'); uuid(journal.nonce, 'journal.nonce');
  uuid(journal.oldGenerationId, 'journal.oldGenerationId'); uuid(journal.newGenerationId, 'journal.newGenerationId');
  uuid(journal.oldReceiptId, 'journal.oldReceiptId'); uuid(journal.newReceiptId, 'journal.newReceiptId');
  const ids = [journal.oldGenerationId, journal.newGenerationId, journal.oldReceiptId, journal.newReceiptId, journal.nonce];
  if (new Set(ids).size !== ids.length) fail('WITNESS_ID_COLLISION', 'journal generation/receipt/nonce 必须 distinct');
  exact(slots, SLOTS, 'slots');
  const built = { old: null, new: null };
  for (const side of ['old', 'new']) {
    exact(slots[side], SLOT_KEYS, `slots.${side}`);
    const s = slots[side];
    uuid(s.generationId, `slots.${side}.generationId`); uuid(s.receiptId, `slots.${side}.receiptId`);
    sha(s.artifactSha256, `slots.${side}.artifactSha256`); abs(s.rootRealpath, `slots.${side}.rootRealpath`);
    int(s.dev, `slots.${side}.dev`); int(s.ino, `slots.${side}.ino`, 1);
    const expectedGen = side === 'old' ? journal.oldGenerationId : journal.newGenerationId;
    const expectedReceipt = side === 'old' ? journal.oldReceiptId : journal.newReceiptId;
    if (s.generationId !== expectedGen || s.receiptId !== expectedReceipt) fail('WITNESS_PLAN_IDENTITY_MISMATCH', `${side} slot 不匹配 journal`);
    built[side] = { ...s };
  }
  if (built.old.generationId === built.new.generationId || built.old.ino === built.new.ino) fail('WITNESS_PLAN_IDENTITY_MISMATCH', 'old/new generation 必须 distinct');
  rootsDisjoint(built.old.rootRealpath, built.new.rootRealpath);
  exact(lock, LOCK_KEYS, 'lock');
  if (!LOCK_PURPOSES.has(lock.purpose) || typeof lock.operationId !== 'string' || !lock.operationId) fail('WITNESS_PLAN_LOCK_INVALID', 'lock 非法');
  return deepFreeze({ schemaVersion: 1, instanceId, journal: { ...journal }, slots: built, lock: { ...lock } });
}

function validatePlan(plan) {
  exact(plan, new Set(['schemaVersion', 'instanceId', 'journal', 'slots', 'lock']), 'plan');
  if (plan.schemaVersion !== 1) fail('WITNESS_SCHEMA_INVALID', 'plan.schemaVersion 必须 1');
  const rebuilt = buildGenerationWitnessPlan({ instanceId: plan.instanceId, journal: plan.journal, slots: plan.slots, lock: plan.lock });
  if (JSON.stringify(rebuilt) !== JSON.stringify(plan)) fail('WITNESS_PLAN_REVALIDATION_FAILED', 'plan 不是 canonical deterministic plan');
  return plan;
}

function validateSlotWitness(plan, witness) {
  exact(witness, WITNESS_KEYS, `witness.${witness?.side ?? '?'}`);
  if (witness.schemaVersion !== 1) fail('WITNESS_SCHEMA_INVALID', 'witness.schemaVersion 必须 1');
  uuid(witness.witnessId, 'witness.witnessId'); uuid(witness.instanceId, 'witness.instanceId'); uuid(witness.nonce, 'witness.nonce');
  if (!SLOTS.has(witness.side)) fail('WITNESS_SCHEMA_INVALID', 'side 非法');
  const slot = plan.slots[witness.side];
  uuid(witness.generationId, 'witness.generationId'); uuid(witness.receiptId, 'witness.receiptId'); sha(witness.artifactSha256, 'witness.artifactSha256');
  abs(witness.rootRealpath, 'witness.rootRealpath'); int(witness.dev, 'witness.dev'); int(witness.ino, 'witness.ino', 1);
  if (witness.instanceId !== plan.instanceId || witness.nonce !== plan.journal.nonce) fail('WITNESS_IDENTITY_MISMATCH', 'instance/nonce 不匹配 plan');
  if (witness.generationId !== slot.generationId || witness.receiptId !== slot.receiptId || witness.artifactSha256 !== slot.artifactSha256
    || witness.rootRealpath !== slot.rootRealpath || witness.dev !== slot.dev || witness.ino !== slot.ino) {
    fail('WITNESS_IDENTITY_MISMATCH', 'witness generation/receipt/hash/dev+ino/root 不匹配 plan');
  }
  if (!PHASES.has(witness.snapshotPhase)) fail('WITNESS_PRE_FIRST_WRITE', '只接受 post-first-write-quiesced witness');
  if (witness.worldWritten !== true || witness.quiesced !== true) fail('WITNESS_NOT_QUIESCED', '世界必须已写且 quiesced');
  int(witness.capturedAtMs, 'witness.capturedAtMs');
  if (!Array.isArray(witness.files) || witness.files.length === 0) fail('WITNESS_CONTENT_INVALID', 'files 必须非空');
  const seen = new Set();
  for (const f of witness.files) {
    if (!isObj(f)) fail('WITNESS_CONTENT_INVALID', 'file 项非法');
    for (const k of Object.keys(f)) if (!['rel', 'size', 'sha256'].includes(k)) fail('WITNESS_SCHEMA_UNKNOWN_FIELD', `file 未知字段 ${k}`);
    rel(f.rel, 'witness.file.rel'); if (seen.has(f.rel)) fail('WITNESS_CONTENT_INVALID', 'duplicate rel'); seen.add(f.rel);
    int(f.size, 'witness.file.size'); sha(f.sha256, 'witness.file.sha256');
  }
  if (witness.contentDigest !== digest(witness.files)) fail('WITNESS_CONTENT_DIGEST_MISMATCH', 'contentDigest 不匹配 files');
  exact(witness.lock, WITNESS_LOCK_KEYS, 'witness.lock');
  if (witness.lock.operationId !== plan.lock.operationId || witness.lock.purpose !== plan.lock.purpose) fail('WITNESS_LOCK_MISMATCH', 'witness lock 不匹配 plan');
  return true;
}

export function validateGenerationWitness({ plan, witnesses } = {}) {
  plan = validatePlan(plan);
  if (!Array.isArray(witnesses) || witnesses.length !== 2) fail('WITNESS_SET_INVALID', '必须 exact old+new witnesses');
  const bySide = new Map();
  for (const w of witnesses) {
    if (!w || !SLOTS.has(w.side) || bySide.has(w.side)) fail('WITNESS_SET_INVALID', 'side 必须 old/new 各一');
    bySide.set(w.side, w);
  }
  validateSlotWitness(plan, bySide.get('old')); validateSlotWitness(plan, bySide.get('new'));
  if (bySide.get('old').dev !== bySide.get('new').dev) fail('WITNESS_VOLUME_MISMATCH', 'old/new 必须同 volume');
  return deepFreeze({
    schemaVersion: 1, status: 'witness_validated', proofKind: PROOF_KIND,
    instanceId: plan.instanceId, nonce: plan.journal.nonce,
    sides: ['old', 'new'], snapshotPhase: 'post-first-write-quiesced',
    authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true,
    evidence: { oldContentDigest: bySide.get('old').contentDigest, newContentDigest: bySide.get('new').contentDigest, lockOperationId: plan.lock.operationId },
  });
}
