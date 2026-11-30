// R102 private pure durable forward-evidence codec. The canonical JSON is
// intended to be stored atomically in SQLite by a later caller; this module has
// no disk/DB/environment access, no store, no side effects, and no authority.
import { createHash } from 'node:crypto';

export const GENERATION_FORWARD_EVIDENCE_DOMAIN = 'mc001:generation-forward-evidence:v1';
export const GENERATION_FORWARD_EVIDENCE_KIND = 'generation-forward-evidence';
const SCHEMA = 1;
const MAX_BYTES = 4 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const KEYS = ['schemaVersion', 'kind', 'instanceId', 'migrationId', 'nonce', 'originalOperationId', 'bindingSha256', 'phase', 'phaseTailSha256', 'observedContentDigest', 'java'];
const JAVA_KEYS = ['executableSha256', 'javaBindingId', 'runtimeId'];
const EXPECTED_KEYS = ['expectedInstanceId', 'expectedMigrationId', 'expectedNonce', 'expectedOriginalOperationId', 'expectedBindingSha256', 'expectedPhaseTailSha256', 'expectedObservedContentDigest', 'expectedJavaBindingId', 'expectedRuntimeId'];

function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exactKeys(obj, keys, label) {
  if (!isObj(obj)) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', `${label} 必须 object`);
  const actual = Object.keys(obj).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', `${label} keys 非 exact`, { actual, expected });
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', `${label} sha256 非法`); }
function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('FORWARD_EVIDENCE_ENCODE_INVALID', 'non-finite number'); return JSON.stringify(value); }
  if (typeof value !== 'object') fail('FORWARD_EVIDENCE_ENCODE_INVALID', 'unsupported value');
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
function digestOf(text) { return createHash('sha256').update(GENERATION_FORWARD_EVIDENCE_DOMAIN).update('\0').update(text).digest('hex'); }
function deepFreeze(v) {
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) return v;
  if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); }
  return v;
}

function validateRecord(record) {
  exactKeys(record, KEYS, 'record');
  if (record.schemaVersion !== SCHEMA) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', 'schemaVersion 非法');
  if (record.kind !== GENERATION_FORWARD_EVIDENCE_KIND) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', 'kind 非法');
  uuid(record.instanceId, 'instanceId'); uuid(record.migrationId, 'migrationId'); uuid(record.nonce, 'nonce'); uuid(record.originalOperationId, 'originalOperationId');
  sha(record.bindingSha256, 'bindingSha256');
  if (record.phase !== 'new_installed') fail('FORWARD_EVIDENCE_PHASE_INVALID', 'phase 必须 new_installed');
  sha(record.phaseTailSha256, 'phaseTailSha256');
  sha(record.observedContentDigest, 'observedContentDigest');
  exactKeys(record.java, JAVA_KEYS, 'java');
  sha(record.java.executableSha256, 'java.executableSha256');
  uuid(record.java.javaBindingId, 'java.javaBindingId'); uuid(record.java.runtimeId, 'java.runtimeId');
  return record;
}
function validateExpected(expected) {
  if (expected === null || expected === undefined) return {};
  if (!isObj(expected)) fail('FORWARD_EVIDENCE_EXPECTED_INVALID', 'expected 必须 object');
  for (const k of Object.keys(expected)) if (!EXPECTED_KEYS.includes(k)) fail('FORWARD_EVIDENCE_EXPECTED_INVALID', `unknown expected ${k}`);
  return expected;
}
function checkExpected(record, expected) {
  const pairs = [
    ['expectedInstanceId', record.instanceId], ['expectedMigrationId', record.migrationId], ['expectedNonce', record.nonce], ['expectedOriginalOperationId', record.originalOperationId],
    ['expectedBindingSha256', record.bindingSha256], ['expectedPhaseTailSha256', record.phaseTailSha256], ['expectedObservedContentDigest', record.observedContentDigest],
    ['expectedJavaBindingId', record.java.javaBindingId], ['expectedRuntimeId', record.java.runtimeId],
  ];
  for (const [k, actual] of pairs) if (expected[k] !== undefined && expected[k] !== actual) fail('FORWARD_EVIDENCE_EXPECTED_MISMATCH', `${k} 与 evidence 不一致`);
}

export function buildGenerationForwardEvidence(input = {}) {
  if (!isObj(input)) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', 'input 必须 object');
  const allowed = ['instanceId', 'migrationId', 'nonce', 'originalOperationId', 'bindingSha256', 'phaseTailSha256', 'observedContentDigest', 'java'];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) fail('FORWARD_EVIDENCE_SCHEMA_INVALID', `unknown input ${k}`);
  const { instanceId, migrationId, nonce, originalOperationId, bindingSha256, phaseTailSha256, observedContentDigest, java } = input;
  exactKeys(java,JAVA_KEYS,'java');
  const record = {
    schemaVersion: SCHEMA, kind: GENERATION_FORWARD_EVIDENCE_KIND,
    instanceId, migrationId, nonce, originalOperationId, bindingSha256, phase: 'new_installed', phaseTailSha256, observedContentDigest,
    java: { executableSha256: java?.executableSha256, javaBindingId: java?.javaBindingId, runtimeId: java?.runtimeId },
  };
  validateRecord(record);
  return deepFreeze(record);
}

export function encodeGenerationForwardEvidence(record) {
  validateRecord(record);
  const text = canonicalJson(record);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= 0 || bytes.length > MAX_BYTES) fail('FORWARD_EVIDENCE_LIMIT', 'evidence 超过 4KiB');
  return deepFreeze({ text, bytes, digest: digestOf(text), record: deepFreeze(record) });
}

export function decodeGenerationForwardEvidence(input, expected = null) {
  const exp = validateExpected(expected);
  let text;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const bytes = Buffer.from(input);
    if (bytes.length <= 0 || bytes.length > MAX_BYTES) fail('FORWARD_EVIDENCE_LIMIT', 'evidence 长度非法');
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM:true }).decode(bytes); } catch { fail('FORWARD_EVIDENCE_DECODE_INVALID', '非 UTF-8'); }
  } else if (typeof input === 'string') {
    text = input;
    if (Buffer.byteLength(text, 'utf8') <= 0 || Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('FORWARD_EVIDENCE_LIMIT', 'evidence 长度非法');
  } else fail('FORWARD_EVIDENCE_DECODE_INVALID', '需要 string/Buffer/Uint8Array');
  let parsed;
  try { parsed = JSON.parse(text); } catch { fail('FORWARD_EVIDENCE_DECODE_INVALID', 'JSON 非法'); }
  validateRecord(parsed);
  const canonical = canonicalJson(parsed);
  if (text !== canonical) fail('FORWARD_EVIDENCE_NOT_CANONICAL', 'evidence 非 canonical bytes');
  checkExpected(parsed, exp);
  return deepFreeze({ schemaVersion: 1, status: 'forward_evidence_decoded', record: parsed, digest: digestOf(text), noWrites: true, authorization: false, startAuthorized: false, publicationAuthorized: false });
}

export function validateGenerationForwardEvidence(record, expected = null) {
  validateRecord(record);
  checkExpected(record, validateExpected(expected));
  const text = canonicalJson(record);
  return deepFreeze({
    schemaVersion: 1, status: 'forward_evidence_valid', record: deepFreeze(record), digest: digestOf(text),
    noWrites: true, authorization: false, startAuthorized: false, publicationAuthorized: false,
  });
}

export const GENERATION_FORWARD_EVIDENCE_LIMITS = Object.freeze({ maxBytes: MAX_BYTES, schemaVersion: SCHEMA });
