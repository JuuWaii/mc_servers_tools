import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  GENERATION_FORWARD_EVIDENCE_DOMAIN,
  buildGenerationForwardEvidence,
  encodeGenerationForwardEvidence,
  decodeGenerationForwardEvidence,
  validateGenerationForwardEvidence,
} from '../runtime/generation-forward-evidence-codec.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const INPUT = Object.freeze({
  instanceId: U(1), migrationId: U(2), nonce: U(3), originalOperationId: U(4),
  bindingSha256: SHA('a'), phaseTailSha256: SHA('b'), observedContentDigest: SHA('d'),
  java: Object.freeze({ executableSha256: SHA('c'), javaBindingId: U(5), runtimeId: U(6) }),
});
function digest(text) { return createHash('sha256').update(GENERATION_FORWARD_EVIDENCE_DOMAIN).update('\0').update(text).digest('hex'); }

test('forward evidence is exact canonical, tiny, deterministic, and binds only required fields', () => {
  const record = buildGenerationForwardEvidence(INPUT);
  assert.deepEqual(record, {
    schemaVersion: 1, kind: 'generation-forward-evidence',
    instanceId: INPUT.instanceId, migrationId: INPUT.migrationId, nonce: INPUT.nonce, originalOperationId: INPUT.originalOperationId,
    bindingSha256: INPUT.bindingSha256, phase: 'new_installed', phaseTailSha256: INPUT.phaseTailSha256, observedContentDigest: INPUT.observedContentDigest,
    java: { executableSha256: INPUT.java.executableSha256, javaBindingId: INPUT.java.javaBindingId, runtimeId: INPUT.java.runtimeId },
  });
  assert.equal(Object.keys(record).includes('core'), false); assert.equal(Object.keys(record).includes('artifact'), false);
  assert.equal(Object.isFrozen(record), true); assert.equal(Object.isFrozen(record.java), true);
  const encoded = encodeGenerationForwardEvidence(record);
  assert.ok(Buffer.isBuffer(encoded.bytes)); assert.equal(encoded.text, encoded.bytes.toString('utf8'));
  assert.equal(encoded.text.includes('\n'), false); assert.ok(encoded.bytes.length < 1024);
  assert.equal(encoded.digest, digest(encoded.text));
  const decoded = decodeGenerationForwardEvidence(encoded.bytes);
  assert.deepEqual(decoded.record, record); assert.equal(decoded.digest, encoded.digest);
  assert.equal(decoded.authorization, false); assert.equal(decoded.noWrites, true);
  const decodedText = decodeGenerationForwardEvidence(encoded.text, {
    expectedInstanceId: INPUT.instanceId, expectedMigrationId: INPUT.migrationId, expectedNonce: INPUT.nonce,
    expectedOriginalOperationId: INPUT.originalOperationId, expectedBindingSha256: INPUT.bindingSha256, expectedPhaseTailSha256: INPUT.phaseTailSha256, expectedObservedContentDigest: INPUT.observedContentDigest,
    expectedJavaBindingId: INPUT.java.javaBindingId, expectedRuntimeId: INPUT.java.runtimeId,
  });
  assert.equal(decodedText.status, 'forward_evidence_decoded');
  assert.equal(encodeGenerationForwardEvidence(buildGenerationForwardEvidence(INPUT)).text, encoded.text);
  assert.deepEqual(validateGenerationForwardEvidence(record).record, record);
});

test('forward evidence rejects phase/wrong IDs/sha/extra/expected injection', () => {
  const record = buildGenerationForwardEvidence(INPUT);
  assert.throws(() => validateGenerationForwardEvidence({ ...record, phase: 'db_committed' }), (e) => e.code === 'FORWARD_EVIDENCE_PHASE_INVALID');
  assert.throws(() => buildGenerationForwardEvidence({ ...INPUT, phase: 'new_installed' }), (e) => e.code === 'FORWARD_EVIDENCE_SCHEMA_INVALID');
  assert.throws(() => buildGenerationForwardEvidence({ ...INPUT, extra: true }), (e) => e.code === 'FORWARD_EVIDENCE_SCHEMA_INVALID');
  assert.throws(() => buildGenerationForwardEvidence({ ...INPUT, java: { ...INPUT.java, runtimeId: 'not-uuid' } }), (e) => e.code === 'FORWARD_EVIDENCE_SCHEMA_INVALID');
  assert.throws(() => buildGenerationForwardEvidence({ ...INPUT, bindingSha256: 'not-sha' }), (e) => e.code === 'FORWARD_EVIDENCE_SCHEMA_INVALID');
  assert.throws(() => buildGenerationForwardEvidence({ ...INPUT, java: { executableSha256: INPUT.java.executableSha256 } }), (e) => e.code === 'FORWARD_EVIDENCE_SCHEMA_INVALID');
  assert.throws(() => encodeGenerationForwardEvidence({ ...record, extra: 1 }), (e) => e.code === 'FORWARD_EVIDENCE_SCHEMA_INVALID');
  assert.throws(() => decodeGenerationForwardEvidence(encodeGenerationForwardEvidence(record).bytes, { expectedInstanceId: U(99) }), (e) => e.code === 'FORWARD_EVIDENCE_EXPECTED_MISMATCH');
  assert.throws(() => decodeGenerationForwardEvidence(encodeGenerationForwardEvidence(record).bytes, { expectedOriginalOperationId: U(99) }), (e) => e.code === 'FORWARD_EVIDENCE_EXPECTED_MISMATCH');
  assert.throws(() => decodeGenerationForwardEvidence(encodeGenerationForwardEvidence(record).bytes, { expectedObservedContentDigest: SHA('e') }), (e) => e.code === 'FORWARD_EVIDENCE_EXPECTED_MISMATCH');
  assert.throws(() => decodeGenerationForwardEvidence(encodeGenerationForwardEvidence(record).bytes, { unknown: 1 }), (e) => e.code === 'FORWARD_EVIDENCE_EXPECTED_INVALID');
});

test('forward evidence rejects noncanonical/duplicate/oversize/malformed bytes', () => {
  const encoded = encodeGenerationForwardEvidence(buildGenerationForwardEvidence(INPUT));
  const text = encoded.text;
  assert.throws(() => decodeGenerationForwardEvidence(` ${text}`), (e) => e.code === 'FORWARD_EVIDENCE_NOT_CANONICAL');
  assert.throws(() => decodeGenerationForwardEvidence(text.replace('"phase":"new_installed"', '"phase":"new_installed","phase":"new_installed"')), (e) => ['FORWARD_EVIDENCE_NOT_CANONICAL', 'FORWARD_EVIDENCE_SCHEMA_INVALID'].includes(e.code));
  assert.throws(() => decodeGenerationForwardEvidence(Buffer.from('{', 'utf8')), (e) => e.code === 'FORWARD_EVIDENCE_DECODE_INVALID');
  assert.throws(() => decodeGenerationForwardEvidence('x'.repeat(4097)), (e) => e.code === 'FORWARD_EVIDENCE_LIMIT');
  assert.throws(() => decodeGenerationForwardEvidence(Buffer.alloc(4097, 0x20)), (e) => e.code === 'FORWARD_EVIDENCE_LIMIT');
  assert.throws(() => decodeGenerationForwardEvidence(Buffer.from([0xff, 0xfe])), (e) => e.code === 'FORWARD_EVIDENCE_DECODE_INVALID');
  const bad = JSON.parse(text); bad.java.runtimeId = U(99); const badText = JSON.stringify(bad, null, 2);
  assert.throws(() => decodeGenerationForwardEvidence(badText), (e) => e.code === 'FORWARD_EVIDENCE_NOT_CANONICAL');
});
