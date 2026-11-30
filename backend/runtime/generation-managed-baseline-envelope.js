// R92 private durable-envelope codec for managed rollback baselines. No disk
// writer and no lifecycle/gate wiring: build/encode/decode/validate only.
// It consumes R91 tree baselines, keeps content and identity digests separate,
// binds plan facts + lock IDs + a domain separator, and never authorizes.
import { createHash } from 'node:crypto';
import path from 'node:path';

export const MANAGED_BASELINE_DOMAIN = 'mc001.generation-managed-baseline.v1';
const DOMAIN_SEPARATOR = `${MANAGED_BASELINE_DOMAIN}\0`;
const SCHEMA = 1;
const MAX_ENVELOPE_BYTES = 64 * 1024;
const MAX_BASELINE_ENTRIES = 10_000;
const MAX_BASELINE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 1 * 1024 * 1024 * 1024;
const MAX_REL = 512;
const MAX_ID = 128;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const ROLES = Object.freeze({ old: 'old-generation', candidate: 'staging-candidate', retained: 'retained-generation' });
const ENVELOPE_KEYS = ['schemaVersion', 'domain', 'plan', 'roles', 'lock', 'payloadDigest'];
const PLAN_KEYS = ['instanceId', 'nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'oldArtifactSha256', 'oldArtifactSize', 'newReceiptId', 'newArtifactSha256', 'newArtifactSize', 'lock'];
const LOCK_KEYS = ['operationId', 'purpose'];

function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exact(obj, keys, label) {
  if (!isObj(obj)) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label} 必须 object`);
  const actual = Object.keys(obj).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label} keys 非 exact`, { actual, expected });
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label} UUID 非法`); return v; }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label} sha256 非法`); return v; }
function safeId(v, label) {
  if (typeof v !== 'string' || !v || v.length > MAX_ID || !/^[A-Za-z0-9._:-]+$/.test(v)) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label} id 非法`);
  return v;
}
function count(v, label) { if (!Number.isInteger(v) || v < 0) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label} 计数非法`); return v; }
function canonicalRelPath(value, label) {
  if (typeof value !== 'string' || !value || value.length > MAX_REL || value.includes('\0') || value.includes('\\') || value.startsWith('/') || value.endsWith('/') || value.includes('//')) {
    fail('MANAGED_BASELINE_PATH_INVALID', `${label} 必须 canonical 相对 managed path`);
  }
  const parts = value.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) fail('MANAGED_BASELINE_PATH_INVALID', `${label} 含非法段`);
  return value;
}
function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('MANAGED_BASELINE_ENCODE_INVALID', 'non-finite number'); return JSON.stringify(value); }
  if (typeof value !== 'object') fail('MANAGED_BASELINE_ENCODE_INVALID', 'unsupported value');
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
function digest(body) { return createHash('sha256').update(DOMAIN_SEPARATOR).update(canonicalJson(body)).digest('hex'); }
function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const k of Object.keys(v)) deepFreeze(v[k]);
    Object.freeze(v);
  }
  return v;
}
function validatePlan(plan, label = 'plan') {
  exact(plan, PLAN_KEYS, label);
  uuid(plan.instanceId, `${label}.instanceId`);
  uuid(plan.nonce, `${label}.nonce`);
  uuid(plan.oldGenerationId, `${label}.oldGenerationId`);
  uuid(plan.newGenerationId, `${label}.newGenerationId`);
  if (plan.oldGenerationId === plan.newGenerationId) fail('MANAGED_BASELINE_PLAN_INVALID', 'old/new generation ID 相同');
  safeId(plan.oldReceiptId, `${label}.oldReceiptId`);
  sha(plan.oldArtifactSha256, `${label}.oldArtifactSha256`);
  if (!Number.isInteger(plan.oldArtifactSize) || plan.oldArtifactSize <= 0 || plan.oldArtifactSize > MAX_ARTIFACT_BYTES) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label}.oldArtifactSize 非法`);
  safeId(plan.newReceiptId, `${label}.newReceiptId`);
  sha(plan.newArtifactSha256, `${label}.newArtifactSha256`);
  if (!Number.isInteger(plan.newArtifactSize) || plan.newArtifactSize <= 0 || plan.newArtifactSize > MAX_ARTIFACT_BYTES) fail('MANAGED_BASELINE_SCHEMA_INVALID', `${label}.newArtifactSize 非法`);
  if (plan.oldReceiptId === plan.newReceiptId) fail('MANAGED_BASELINE_PLAN_INVALID', 'old/new receipt ID 相同');
  exact(plan.lock, LOCK_KEYS, `${label}.lock`);
  safeId(plan.lock.operationId, `${label}.lock.operationId`);
  if (!LOCK_PURPOSES.has(plan.lock.purpose)) fail('MANAGED_BASELINE_PLAN_INVALID', 'lock purpose 非法');
  return plan;
}
function validateBaselineInput(baseline, label) {
  if (!isObj(baseline) || baseline.schemaVersion !== SCHEMA || baseline.kind !== 'generation-tree-rollback-baseline') fail('MANAGED_BASELINE_INPUT_INVALID', `${label} baseline schema 非法`);
  if (!Array.isArray(baseline.entries) || !Number.isInteger(baseline.fileCount) || !Number.isInteger(baseline.dirCount) || !Number.isInteger(baseline.totalBytes)) fail('MANAGED_BASELINE_INPUT_INVALID', `${label} baseline entries/counts 非法`);
  if (baseline.entries.length > MAX_BASELINE_ENTRIES) fail('MANAGED_BASELINE_LIMIT', `${label} entries 超过分配上限`);
  if (baseline.fileCount + baseline.dirCount !== baseline.entries.length) fail('MANAGED_BASELINE_INPUT_INVALID', `${label} counts 与 entries 不一致`);
  if (baseline.totalBytes > MAX_BASELINE_BYTES) fail('MANAGED_BASELINE_LIMIT', `${label} totalBytes 超过分配上限`);
  if (!baseline.rootIdentity || typeof baseline.rootIdentity !== 'object') fail('MANAGED_BASELINE_INPUT_INVALID', `${label} rootIdentity 缺失`);
  const entries = baseline.entries;
  let files = 0; let dirs = 0; let total = 0; let prev = null;
  for (const e of entries) {
    if (!isObj(e) || typeof e.rel !== 'string' || !canonicalRelativePathSafe(e.rel) || (e.type !== 'dir' && e.type !== 'file')) fail('MANAGED_BASELINE_INPUT_INVALID', `${label} entry 非法`);
    if (prev !== null && e.rel <= prev) fail('MANAGED_BASELINE_INPUT_INVALID', `${label} entries 非严格排序`);
    prev = e.rel;
    if (e.type === 'file') {
      files += 1;
      if (!Number.isInteger(e.size) || e.size < 0 || !SHA_RE.test(String(e.sha256))) fail('MANAGED_BASELINE_INPUT_INVALID', `${label} file entry 非法`);
      total += e.size;
    } else dirs += 1;
  }
  if (files !== baseline.fileCount || dirs !== baseline.dirCount || total !== baseline.totalBytes) fail('MANAGED_BASELINE_INPUT_INVALID', `${label} baseline counts 不一致`);
  const computed = createHash('sha256').update(JSON.stringify({ schemaVersion: SCHEMA, entries })).digest('hex');
  if (baseline.digest !== computed) fail('MANAGED_BASELINE_INPUT_INVALID', `${label} baseline digest 不一致`);
  return baseline;
}
function canonicalRelativePathSafe(v) {
  return typeof v === 'string' && v && v.length <= MAX_REL && !v.includes('\0') && !v.includes('\\') && !v.startsWith('/') && !v.endsWith('/') && !v.includes('//') && !v.split('/').some((p) => !p || p === '.' || p === '..');
}
function summarizeBaseline(baseline, label) {
  validateBaselineInput(baseline, label);
  const contentEntries = baseline.entries.map((e) => e.type === 'file'
    ? { rel: e.rel, type: 'file', size: e.size, sha256: e.sha256 }
    : { rel: e.rel, type: 'dir' });
  const identityEntries = baseline.entries.map((e) => e.type === 'file'
    ? { rel: e.rel, type: 'file', dev: e.dev, ino: e.ino, mode: e.mode, nlink: e.nlink, size: e.size, mtimeMs: e.mtimeMs, ctimeMs: e.ctimeMs }
    : { rel: e.rel, type: 'dir', dev: e.dev, ino: e.ino, mode: e.mode, nlink: e.nlink, size: e.size, mtimeMs: e.mtimeMs, ctimeMs: e.ctimeMs });
  const contentDigest = createHash('sha256').update(JSON.stringify({ schemaVersion: SCHEMA, entries: contentEntries })).digest('hex');
  const identityDigest = createHash('sha256').update(JSON.stringify({ schemaVersion: SCHEMA, rootIdentity: baseline.rootIdentity, entries: identityEntries })).digest('hex');
  return { files: baseline.fileCount, dirs: baseline.dirCount, totalBytes: baseline.totalBytes, contentDigest, identityDigest };
}
function validateRoleEntry(entry, expectedRole, label) {
  exact(entry, ['role', 'relativePath', 'files', 'dirs', 'totalBytes', 'contentDigest', 'identityDigest'], label);
  if (entry.role !== expectedRole) fail('MANAGED_BASELINE_ROLE_INVALID', `${label} role 非法`);
  canonicalRelPath(entry.relativePath, `${label}.relativePath`);
  count(entry.files, `${label}.files`); count(entry.dirs, `${label}.dirs`); count(entry.totalBytes, `${label}.totalBytes`);
  sha(entry.contentDigest, `${label}.contentDigest`); sha(entry.identityDigest, `${label}.identityDigest`);
  return entry;
}
function envelopeBody(envelope) {
  const { payloadDigest, ...body } = envelope;
  return body;
}
function validateEnvelopeShape(envelope, expectedPlan = null) {
  exact(envelope, ENVELOPE_KEYS, 'envelope');
  if (envelope.schemaVersion !== SCHEMA) fail('MANAGED_BASELINE_SCHEMA_INVALID', 'schemaVersion 非法');
  if (envelope.domain !== MANAGED_BASELINE_DOMAIN) fail('MANAGED_BASELINE_DOMAIN_INVALID', 'domain 非法');
  validatePlan(envelope.plan, 'envelope.plan');
  exact(envelope.roles, ['old', 'candidate', 'retained'], 'envelope.roles');
  validateRoleEntry(envelope.roles.old, ROLES.old, 'envelope.roles.old');
  validateRoleEntry(envelope.roles.candidate, ROLES.candidate, 'envelope.roles.candidate');
  exact(envelope.roles.retained, ['role', 'relativePath'], 'envelope.roles.retained');
  if (envelope.roles.retained.role !== ROLES.retained) fail('MANAGED_BASELINE_ROLE_INVALID', 'retained role 非法');
  canonicalRelPath(envelope.roles.retained.relativePath, 'envelope.roles.retained.relativePath');
  if (envelope.roles.old.relativePath === envelope.roles.candidate.relativePath || envelope.roles.old.relativePath === envelope.roles.retained.relativePath || envelope.roles.candidate.relativePath === envelope.roles.retained.relativePath) fail('MANAGED_BASELINE_PATH_INVALID', 'roles path 不得相同');
  const expectedPaths = expectedRolePaths(envelope.plan);
  if (envelope.roles.old.relativePath !== expectedPaths.old || envelope.roles.candidate.relativePath !== expectedPaths.candidate || envelope.roles.retained.relativePath !== expectedPaths.retained) {
    fail('MANAGED_BASELINE_ROLE_PATH_MISMATCH', 'envelope roles 非 exact managed path', { expected: expectedPaths });
  }
  exact(envelope.lock, LOCK_KEYS, 'envelope.lock');
  if (envelope.lock.operationId !== envelope.plan.lock.operationId || envelope.lock.purpose !== envelope.plan.lock.purpose) {
    fail('MANAGED_BASELINE_LOCK_MISMATCH', 'envelope lock 与 plan.lock 不一致');
  }
  sha(envelope.payloadDigest, 'envelope.payloadDigest');
  const expectedDigest = digest(envelopeBody(envelope));
  if (envelope.payloadDigest !== expectedDigest) fail('MANAGED_BASELINE_DIGEST_MISMATCH', 'payloadDigest 不匹配');
  if (expectedPlan !== null) {
    validatePlan(expectedPlan, 'expectedPlan');
    if (canonicalJson(expectedPlan) !== canonicalJson(envelope.plan) || canonicalJson(expectedPlan.lock) !== canonicalJson(envelope.lock)) {
      fail('MANAGED_BASELINE_PLAN_MISMATCH', 'plan facts 与 expectedPlan 不一致');
    }
  }
  return deepFreeze(envelope);
}

function expectedRolePaths(plan) {
  return {
    old: `instances/${plan.instanceId}`,
    candidate: `generation-staging/${plan.instanceId}/${plan.nonce}`,
    retained: `generations/${plan.instanceId}/old-${plan.nonce}`,
  };
}
function canonicalManagedRoot(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.normalize(value) !== value || value.includes('\0')) fail('MANAGED_BASELINE_MANAGED_ROOT_INVALID', 'managedRoot 必须是 canonical 绝对路径');
  return value;
}
function assertBaselineRootPath({ baseline, relativePath, managedRoot, label }) {
  if (typeof baseline.rootRealpath !== 'string' || !path.isAbsolute(baseline.rootRealpath) || path.normalize(baseline.rootRealpath) !== baseline.rootRealpath) {
    fail('MANAGED_BASELINE_INPUT_INVALID', `${label} rootRealpath 非 canonical 绝对路径`);
  }
  if (managedRoot !== null) {
    const expected = path.join(managedRoot, relativePath);
    if (baseline.rootRealpath !== expected) {
      fail('MANAGED_BASELINE_BASELINE_ROOT_MISMATCH', `${label} rootRealpath 与 managedRoot+role path 不一致`, { expected, actual: baseline.rootRealpath });
    }
  }
  if (!baseline.rootRealpath.endsWith(`${path.sep}${relativePath}`)) {
    fail('MANAGED_BASELINE_BASELINE_ROOT_MISMATCH', `${label} rootRealpath 不以 role path 结尾`, { relativePath, actual: baseline.rootRealpath });
  }
}

export function buildManagedBaselineEnvelope(input = {}) {
  const allowed = new Set(['plan', 'oldBaseline', 'candidateBaseline', 'managedRoot']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail('MANAGED_BASELINE_SCHEMA_INVALID', `unknown builder input ${key}`);
  const { plan, oldBaseline, candidateBaseline, managedRoot: suppliedRoot = null } = input;
  validatePlan(plan);
  const managedRoot = canonicalManagedRoot(suppliedRoot);
  const expected = expectedRolePaths(plan);
  const oldPath = canonicalRelPath(expected.old, 'roles.old.relativePath');
  const candidatePath = canonicalRelPath(expected.candidate, 'roles.candidate.relativePath');
  const retainedPath = canonicalRelPath(expected.retained, 'roles.retained.relativePath');
  if (oldPath === candidatePath || oldPath === retainedPath || candidatePath === retainedPath) fail('MANAGED_BASELINE_PATH_INVALID', 'old/candidate/retained path 不得相同');
  assertBaselineRootPath({ baseline: oldBaseline, relativePath: oldPath, managedRoot, label: 'oldBaseline' });
  assertBaselineRootPath({ baseline: candidateBaseline, relativePath: candidatePath, managedRoot, label: 'candidateBaseline' });
  const oldSummary = summarizeBaseline(oldBaseline, 'oldBaseline');
  const candidateSummary = summarizeBaseline(candidateBaseline, 'candidateBaseline');
  const envelope = {
    schemaVersion: SCHEMA,
    domain: MANAGED_BASELINE_DOMAIN,
    plan: {
      instanceId: plan.instanceId,
      nonce: plan.nonce,
      oldGenerationId: plan.oldGenerationId,
      newGenerationId: plan.newGenerationId,
      oldReceiptId: plan.oldReceiptId,
      oldArtifactSha256: plan.oldArtifactSha256,
      oldArtifactSize: plan.oldArtifactSize,
      newReceiptId: plan.newReceiptId,
      newArtifactSha256: plan.newArtifactSha256,
      newArtifactSize: plan.newArtifactSize,
      lock: { operationId: plan.lock.operationId, purpose: plan.lock.purpose },
    },
    roles: {
      old: { role: ROLES.old, relativePath: oldPath, ...oldSummary },
      candidate: { role: ROLES.candidate, relativePath: candidatePath, ...candidateSummary },
      retained: { role: ROLES.retained, relativePath: retainedPath },
    },
    lock: { operationId: plan.lock.operationId, purpose: plan.lock.purpose },
  };
  envelope.payloadDigest = digest(envelope);
  return deepFreeze(validateEnvelopeShape(envelope));
}

export function encodeManagedBaselineEnvelope(envelope) {
  const validated = validateEnvelopeShape(envelope);
  const bytes = Buffer.from(canonicalJson(validated), 'utf8');
  if (bytes.length > MAX_ENVELOPE_BYTES) fail('MANAGED_BASELINE_LIMIT', 'envelope 超过 64KiB');
  return bytes;
}

export function decodeManagedBaselineEnvelope(bytes, { expectedPlan = null } = {}) {
  if (!(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array)) fail('MANAGED_BASELINE_DECODE_INVALID', '需要 Buffer/Uint8Array');
  const buf = Buffer.from(bytes);
  if (buf.length <= 0 || buf.length > MAX_ENVELOPE_BYTES) fail('MANAGED_BASELINE_LIMIT', 'envelope 长度非法');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { fail('MANAGED_BASELINE_DECODE_INVALID', '非 UTF-8'); }
  let parsed;
  try { parsed = JSON.parse(text); } catch { fail('MANAGED_BASELINE_DECODE_INVALID', 'JSON 非法'); }
  const validated = validateEnvelopeShape(parsed, expectedPlan);
  if (canonicalJson(validated) !== text) fail('MANAGED_BASELINE_NOT_CANONICAL', '非 canonical bytes');
  return validated;
}

export function validateManagedBaselineEnvelope({ envelope, expectedPlan = null } = {}) {
  const validated = deepFreeze(validateEnvelopeShape(envelope, expectedPlan));
  return Object.freeze({
    schemaVersion: SCHEMA,
    status: 'managed_baseline_envelope_valid',
    payloadDigest: validated.payloadDigest,
    domain: validated.domain,
    authorization: false,
    publicationAuthorized: false,
    startAuthorized: false,
    noWrites: true,
  });
}

export const MANAGED_BASELINE_LIMITS = Object.freeze({ envelopeBytes: MAX_ENVELOPE_BYTES, baselineEntries: MAX_BASELINE_ENTRIES, baselineBytes: MAX_BASELINE_BYTES, artifactBytes: MAX_ARTIFACT_BYTES });
export function expectedManagedRolePaths(plan) { validatePlan(plan); return Object.freeze(expectedRolePaths(plan)); }

/** R94: path-agnostic tree summary for acceptance/actual-behavior checks.
 * Accepts a baseline whose old root was observed anywhere; no managedRoot,
 * no role-path requirement, no authorization. Returns the existing summary
 * (files/dirs/totalBytes/contentDigest/identityDigest) frozen. */
export function summarizeManagedGenerationTree({ baseline, label = 'managed-generation-tree' } = {}) {
  return deepFreeze(summarizeBaseline(baseline, label));
}
