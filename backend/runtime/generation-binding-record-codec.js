// R93 private outer record codec for the R92 managed-baseline envelope.
// Record = { schemaVersion, domain, migrationId, intentSha256, envelope }.
// No disk writer, no authorization; canonical bounded bytes only.
import { createHash } from 'node:crypto';
import {
  validateManagedBaselineEnvelope,
} from './generation-managed-baseline-envelope.js';

export const GENERATION_BINDING_RECORD_DOMAIN = 'mc001.generation-binding-precommit-record.v1';
const SCHEMA = 1;
const MAX_RECORD_BYTES = 64 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const KEYS = ['schemaVersion', 'domain', 'migrationId', 'intentSha256', 'envelope', 'payloadDigest'];
function payloadDigest({schemaVersion,domain,migrationId,intentSha256,envelope}) {
  return createHash('sha256').update(GENERATION_BINDING_RECORD_DOMAIN+'\0').update(canonicalJson({schemaVersion,domain,migrationId,intentSha256,envelope})).digest('hex');
}

function fail(code, message, details = {}) { const e = new Error(message); e.code = code; Object.assign(e, details); throw e; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function exact(obj, keys, label) {
  if (!isObj(obj)) fail('BINDING_RECORD_SCHEMA_INVALID', `${label} 必须 object`);
  const actual = Object.keys(obj).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('BINDING_RECORD_SCHEMA_INVALID', `${label} keys 非 exact`, { actual, expected });
}
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('BINDING_RECORD_SCHEMA_INVALID', `${label} UUID 非法`); }
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('BINDING_RECORD_SCHEMA_INVALID', `${label} sha256 非法`); }
function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('BINDING_RECORD_ENCODE_INVALID', 'non-finite number'); return JSON.stringify(value); }
  if (typeof value !== 'object') fail('BINDING_RECORD_ENCODE_INVALID', 'unsupported value');
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
function deepFreeze(v) { if (v && typeof v === 'object' && !Object.isFrozen(v)) { for (const k of Object.keys(v)) deepFreeze(v[k]); Object.freeze(v); } return v; }
function validateShape(record, expected = {}) {
  exact(record, KEYS, 'record');
  if (record.schemaVersion !== SCHEMA) fail('BINDING_RECORD_SCHEMA_INVALID', 'schemaVersion 非法');
  if (record.domain !== GENERATION_BINDING_RECORD_DOMAIN) fail('BINDING_RECORD_DOMAIN_INVALID', 'domain 非法');
  uuid(record.migrationId, 'migrationId');
  sha(record.intentSha256, 'intentSha256');
  const envelopeValidation = validateManagedBaselineEnvelope({ envelope: record.envelope });
  if (envelopeValidation.authorization || envelopeValidation.publicationAuthorized || envelopeValidation.startAuthorized) fail('BINDING_RECORD_AUTH_FORBIDDEN', 'envelope 不得授权');
  if(record.payloadDigest!==payloadDigest(record))fail('BINDING_RECORD_DIGEST_MISMATCH','外层记录哈希不匹配');
  if (expected.expectedMigrationId !== null && expected.expectedMigrationId !== undefined) {
    uuid(expected.expectedMigrationId, 'expectedMigrationId');
    if (record.migrationId !== expected.expectedMigrationId) fail('BINDING_RECORD_MIGRATION_MISMATCH', 'migrationId 与 expectation 不一致');
  }
  if (expected.expectedIntentSha256 !== null && expected.expectedIntentSha256 !== undefined) {
    sha(expected.expectedIntentSha256, 'expectedIntentSha256');
    if (record.intentSha256 !== expected.expectedIntentSha256) fail('BINDING_RECORD_INTENT_SHA_MISMATCH', 'intentSha256 与 expectation 不一致');
  }
  if (expected.expectedPlan !== null && expected.expectedPlan !== undefined) {
    const rebuilt = validateManagedBaselineEnvelope({ envelope: record.envelope, expectedPlan: expected.expectedPlan });
    if (rebuilt.authorization || rebuilt.publicationAuthorized || rebuilt.startAuthorized) fail('BINDING_RECORD_AUTH_FORBIDDEN', 'validator 不得授权');
  }
  return record;
}

export function buildGenerationBindingRecord({ migrationId, intentSha256, envelope } = {}) {
  uuid(migrationId, 'migrationId'); sha(intentSha256, 'intentSha256');
  validateManagedBaselineEnvelope({ envelope });
  const body = { schemaVersion: SCHEMA, domain: GENERATION_BINDING_RECORD_DOMAIN, migrationId, intentSha256, envelope: deepFreeze(envelope) };
  return deepFreeze(validateShape({...body,payloadDigest:payloadDigest(body)}));
}

export function encodeGenerationBindingRecord(record) {
  const validated = validateShape(record);
  const bytes = Buffer.from(canonicalJson(validated), 'utf8');
  if (bytes.length <= 0 || bytes.length > MAX_RECORD_BYTES) fail('BINDING_RECORD_LIMIT', 'record 超过 64KiB');
  return bytes;
}

export function decodeGenerationBindingRecord(bytes, { expectedMigrationId = null, expectedIntentSha256 = null, expectedPlan = null } = {}) {
  if (!(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array)) fail('BINDING_RECORD_DECODE_INVALID', '需要 Buffer/Uint8Array');
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_RECORD_BYTES) fail('BINDING_RECORD_LIMIT', 'record 长度非法');
  const buf = Buffer.from(bytes);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { fail('BINDING_RECORD_DECODE_INVALID', '非 UTF-8'); }
  let parsed;
  try { parsed = JSON.parse(text); } catch { fail('BINDING_RECORD_DECODE_INVALID', 'JSON 非法'); }
  const validated = validateShape(parsed, { expectedMigrationId, expectedIntentSha256, expectedPlan });
  if (canonicalJson(validated) !== text) fail('BINDING_RECORD_NOT_CANONICAL', '非 canonical bytes');
  return validated;
}

export function validateGenerationBindingRecord({ record, expectedMigrationId = null, expectedIntentSha256 = null, expectedPlan = null } = {}) {
  validateShape(record, { expectedMigrationId, expectedIntentSha256, expectedPlan });
  return Object.freeze({
    schemaVersion: SCHEMA,
    status: 'generation_binding_record_valid',
    domain: record.domain,
    migrationId: record.migrationId,
    intentSha256: record.intentSha256,
    authorization: false,
    publicationAuthorized: false,
    startAuthorized: false,
    noWrites: true,
  });
}

export const GENERATION_BINDING_RECORD_LIMITS = Object.freeze({ recordBytes: MAX_RECORD_BYTES, envelopeBytes: 64 * 1024 });
