// R112 private pure immutable first-launch config evidence codec. It has no
// DB/FS/network access, writes nothing, and never authorizes start/publication.
import { createHash } from 'node:crypto';

export const FIRST_LAUNCH_CONFIG_EVIDENCE_DOMAIN = 'mc001:first-launch-config-evidence:v1';
export const FIRST_LAUNCH_CONFIG_EVIDENCE_KIND = 'first-launch-config-evidence';
const SCHEMA = 1;
const MAX_BYTES = 8 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const KEYS = ['schemaVersion', 'kind', 'observationKind', 'evidenceId', 'instanceId', 'migrationId', 'nonce', 'originalOperationId', 'forwardEvidenceSha256', 'journal', 'configs', 'nonConfigDigest', 'root', 'files', 'createdAtMs'];
const JOURNAL_KEYS = ['phase', 'phaseTailSha256'];
const CONFIG_KEYS = ['sourceSha256', 'sourceSize', 'trialSha256', 'trialSize', 'targetSha256', 'targetSize'];
const ROOT_KEYS = ['dev', 'ino', 'mode'];
const FILES_KEYS = ['count', 'totalBytes'];
const EXPECTED_KEYS = ['expectedEvidenceId', 'expectedInstanceId', 'expectedMigrationId', 'expectedNonce', 'expectedOriginalOperationId', 'expectedForwardEvidenceSha256', 'expectedPhaseTailSha256', 'expectedSourceConfigSha256', 'expectedSourceConfigSize', 'expectedTrialConfigSha256', 'expectedTrialConfigSize', 'expectedTargetConfigSha256', 'expectedTargetConfigSize', 'expectedNonConfigDigest'];

function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exactKeys(obj, keys, label) {
  if (!isObj(obj)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', `${label} 必须 object`);
  const actual = Object.keys(obj).sort(); const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', `${label} keys 非 exact`, { actual, expected });
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', `${label} sha256 非法`); }
function nonNegInt(v, label, max = Number.MAX_SAFE_INTEGER) { if (!Number.isSafeInteger(v) || v < 0 || v > max) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', `${label} 非非负安全整数`); }
function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_ENCODE_INVALID', 'non-finite number'); return JSON.stringify(value); }
  if (typeof value !== 'object') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_ENCODE_INVALID', 'unsupported value');
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
function digestOf(text) { return createHash('sha256').update(FIRST_LAUNCH_CONFIG_EVIDENCE_DOMAIN).update('\0').update(text).digest('hex'); }
function deepFreeze(v) {
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) return v;
  if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); }
  return v;
}

function validateRecord(record) {
  exactKeys(record, KEYS, 'record');
  if (record.schemaVersion !== SCHEMA) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', 'schemaVersion 非法');
  if (record.kind !== FIRST_LAUNCH_CONFIG_EVIDENCE_KIND) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', 'kind 非法');
  if (record.observationKind !== 'private-caller-sealed-placeholder') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', 'observationKind 必须是 private caller sealed placeholder');
  uuid(record.evidenceId, 'evidenceId'); uuid(record.instanceId, 'instanceId'); uuid(record.migrationId, 'migrationId'); uuid(record.nonce, 'nonce'); uuid(record.originalOperationId, 'originalOperationId');
  sha(record.forwardEvidenceSha256, 'forwardEvidenceSha256');
  exactKeys(record.journal, JOURNAL_KEYS, 'journal'); if (record.journal.phase !== 'db_committed') fail('FIRST_LAUNCH_CONFIG_EVIDENCE_PHASE_INVALID', 'journal.phase 必须 db_committed'); sha(record.journal.phaseTailSha256, 'journal.phaseTailSha256');
  exactKeys(record.configs, CONFIG_KEYS, 'configs'); sha(record.configs.sourceSha256, 'configs.sourceSha256'); nonNegInt(record.configs.sourceSize, 'configs.sourceSize');
  sha(record.configs.trialSha256, 'configs.trialSha256'); nonNegInt(record.configs.trialSize, 'configs.trialSize');
  sha(record.configs.targetSha256, 'configs.targetSha256'); nonNegInt(record.configs.targetSize, 'configs.targetSize');
  if (record.configs.sourceSize <= 0 || record.configs.trialSize <= 0 || record.configs.targetSize <= 0) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', 'config sizes 必须 >0');
  sha(record.nonConfigDigest, 'nonConfigDigest');
  exactKeys(record.root, ROOT_KEYS, 'root'); nonNegInt(record.root.dev, 'root.dev'); nonNegInt(record.root.ino, 'root.ino'); nonNegInt(record.root.mode, 'root.mode');
  exactKeys(record.files, FILES_KEYS, 'files'); nonNegInt(record.files.count, 'files.count', 10000000); nonNegInt(record.files.totalBytes, 'files.totalBytes');
  nonNegInt(record.createdAtMs, 'createdAtMs'); if (record.createdAtMs <= 0) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', 'createdAtMs 必须 >0');
  return record;
}
function validateExpected(expected) {
  if (expected === null || expected === undefined) return {};
  if (!isObj(expected)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_EXPECTED_INVALID', 'expected 必须 object');
  for (const k of Object.keys(expected)) if (!EXPECTED_KEYS.includes(k)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_EXPECTED_INVALID', `unknown expected ${k}`);
  return expected;
}
function checkExpected(record, expected) {
  const pairs = [
    ['expectedEvidenceId', record.evidenceId], ['expectedInstanceId', record.instanceId], ['expectedMigrationId', record.migrationId],
    ['expectedNonce', record.nonce], ['expectedOriginalOperationId', record.originalOperationId], ['expectedForwardEvidenceSha256', record.forwardEvidenceSha256],
    ['expectedPhaseTailSha256', record.journal.phaseTailSha256], ['expectedSourceConfigSha256', record.configs.sourceSha256],
    ['expectedSourceConfigSize', record.configs.sourceSize], ['expectedTrialConfigSha256', record.configs.trialSha256], ['expectedTrialConfigSize', record.configs.trialSize],
    ['expectedTargetConfigSha256', record.configs.targetSha256], ['expectedTargetConfigSize', record.configs.targetSize], ['expectedNonConfigDigest', record.nonConfigDigest],
  ];
  for (const [k, actual] of pairs) if (expected[k] !== undefined && expected[k] !== actual) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_EXPECTED_MISMATCH', `${k} 与 evidence 不一致`);
}

export function buildFirstLaunchConfigEvidence(input = {}) {
  if (!isObj(input)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', 'input 必须 object');
  const allowed = ['evidenceId', 'instanceId', 'migrationId', 'nonce', 'originalOperationId', 'forwardEvidenceSha256', 'phaseTailSha256', 'sourceConfigSha256', 'sourceConfigSize', 'trialConfigSha256', 'trialConfigSize', 'targetConfigSha256', 'targetConfigSize', 'nonConfigDigest', 'root', 'files', 'createdAtMs'];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_SCHEMA_INVALID', `unknown input ${k}`);
  const record = {
    schemaVersion: SCHEMA, kind: FIRST_LAUNCH_CONFIG_EVIDENCE_KIND, observationKind: 'private-caller-sealed-placeholder',
    evidenceId: input.evidenceId, instanceId: input.instanceId, migrationId: input.migrationId, nonce: input.nonce,
    originalOperationId: input.originalOperationId, forwardEvidenceSha256: input.forwardEvidenceSha256,
    journal: { phase: 'db_committed', phaseTailSha256: input.phaseTailSha256 },
    configs: { sourceSha256: input.sourceConfigSha256, sourceSize: input.sourceConfigSize, trialSha256: input.trialConfigSha256, trialSize: input.trialConfigSize, targetSha256: input.targetConfigSha256, targetSize: input.targetConfigSize },
    nonConfigDigest: input.nonConfigDigest,
    root: { dev: input.root?.dev, ino: input.root?.ino, mode: input.root?.mode },
    files: { count: input.files?.count, totalBytes: input.files?.totalBytes },
    createdAtMs: input.createdAtMs,
  };
  validateRecord(record);
  return deepFreeze(record);
}

export function encodeFirstLaunchConfigEvidence(record) {
  validateRecord(record);
  const text = canonicalJson(record); const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= 0 || bytes.length > MAX_BYTES) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_LIMIT', 'evidence 超过 8KiB');
  return deepFreeze({ text, bytes, digest: digestOf(text), record: deepFreeze(record) });
}

export function decodeFirstLaunchConfigEvidence(input, expected = null) {
  const exp = validateExpected(expected);
  let text;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const bytes = Buffer.from(input);
    if (bytes.length <= 0 || bytes.length > MAX_BYTES) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_LIMIT', 'evidence 长度非法');
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { fail('FIRST_LAUNCH_CONFIG_EVIDENCE_DECODE_INVALID', '非 UTF-8'); }
  } else if (typeof input === 'string') {
    text = input;
    if (Buffer.byteLength(text, 'utf8') <= 0 || Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_LIMIT', 'evidence 长度非法');
  } else fail('FIRST_LAUNCH_CONFIG_EVIDENCE_DECODE_INVALID', '需要 string/Buffer/Uint8Array');
  let parsed; try { parsed = JSON.parse(text); } catch { fail('FIRST_LAUNCH_CONFIG_EVIDENCE_DECODE_INVALID', 'JSON 非法'); }
  validateRecord(parsed);
  if (text !== canonicalJson(parsed)) fail('FIRST_LAUNCH_CONFIG_EVIDENCE_NOT_CANONICAL', 'evidence 非 canonical bytes');
  checkExpected(parsed, exp);
  return deepFreeze({ schemaVersion: 1, status: 'first_launch_config_evidence_decoded', record: parsed, digest: digestOf(text), noWrites: true, privateObservation: true, placeholder: true, callerFactsUnverified: true, authorization: false, startAuthorized: false, publicationAuthorized: false });
}

export function validateFirstLaunchConfigEvidence(record, expected = null) {
  validateRecord(record);
  checkExpected(record, validateExpected(expected));
  const text = canonicalJson(record);
  return deepFreeze({ schemaVersion: 1, status: 'first_launch_config_evidence_valid', record: deepFreeze(record), digest: digestOf(text), noWrites: true, privateObservation: true, placeholder: true, callerFactsUnverified: true, authorization: false, startAuthorized: false, publicationAuthorized: false });
}

export const FIRST_LAUNCH_CONFIG_EVIDENCE_LIMITS = Object.freeze({ maxBytes: MAX_BYTES, schemaVersion: SCHEMA });
