import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { collectGenerationPairBaseline } from '../runtime/generation-tree-baseline.js';
import {
  MANAGED_BASELINE_DOMAIN,
  buildManagedBaselineEnvelope,
  encodeManagedBaselineEnvelope,
  decodeManagedBaselineEnvelope,
  validateManagedBaselineEnvelope,
} from '../runtime/generation-managed-baseline-envelope.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const INSTANCE = '00000000-0000-4000-8000-000000000001';
const NONCE = '00000000-0000-4000-8000-000000000002';
const OLD_GEN = '00000000-0000-4000-8000-000000000003';
const NEW_GEN = '00000000-0000-4000-8000-000000000004';
const LOCK_OP = '00000000-0000-4000-8000-000000000005';
const OLD_ARTIFACT_SHA = 'a'.repeat(64);
const NEW_ARTIFACT_SHA = 'b'.repeat(64);
const PLAN = Object.freeze({
  instanceId: INSTANCE,
  nonce: NONCE,
  oldGenerationId: OLD_GEN,
  newGenerationId: NEW_GEN,
  oldReceiptId: 'receipt-old',
  oldArtifactSha256: OLD_ARTIFACT_SHA,
  oldArtifactSize: 42_781_488,
  newReceiptId: 'receipt-new',
  newArtifactSha256: NEW_ARTIFACT_SHA,
  newArtifactSize: 51_437_498,
  lock: Object.freeze({ operationId: LOCK_OP, purpose: 'migration' }),
});
const ROLES = Object.freeze({
  old: Object.freeze({ role: 'old-generation', relativePath: `instances/${INSTANCE}` }),
  candidate: Object.freeze({ role: 'staging-candidate', relativePath: `generation-staging/${INSTANCE}/${NONCE}` }),
  retained: Object.freeze({ role: 'retained-generation', relativePath: `generations/${INSTANCE}/old-${NONCE}` }),
});
function rootDir(label) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mc001-envelope-${label}-`))); }
function makeTree(root, files, dirs = []) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const d of dirs) fs.mkdirSync(path.join(root, d), { recursive: true, mode: 0o700 });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, rel), content, { mode: 0o600 });
  }
}
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
function cleanup(...roots) { for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } } }
async function fixture() {
  const manager = rootDir('manager');
  const a = path.join(manager, 'instances', INSTANCE);
  const b = path.join(manager, 'generation-staging', INSTANCE, NONCE);
  makeTree(a, { 'level.dat': 'old', 'region/r.0.0.mca': 'region' }, ['empty']);
  makeTree(b, { 'level.dat': 'candidate' }, ['world/empty']);
  const pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
  return { manager, a, b, pair };
}
function build(pair, extra = {}) {
  return buildManagedBaselineEnvelope({ plan: PLAN, oldBaseline: pair.old, candidateBaseline: pair.staging, ...extra });
}

test('build/encode/decode are deterministic and preserve plan/roles/content+identity digests', async () => {
  const { manager, a, b, pair } = await fixture();
  try {
    const envelope = build(pair);
    assert.equal(envelope.schemaVersion, 1);
    assert.equal(envelope.domain, MANAGED_BASELINE_DOMAIN);
    assert.deepEqual(envelope.plan, PLAN);
    assert.equal(envelope.roles.old.relativePath, `instances/${INSTANCE}`);
    assert.equal(envelope.roles.candidate.relativePath, `generation-staging/${INSTANCE}/${NONCE}`);
    assert.equal(envelope.roles.retained.relativePath, `generations/${INSTANCE}/old-${NONCE}`);
    assert.equal(envelope.roles.old.role, 'old-generation');
    assert.equal(envelope.roles.candidate.role, 'staging-candidate');
    assert.equal(envelope.roles.retained.role, 'retained-generation');
    assert.equal('contentDigest' in envelope.roles.retained, false);
    assert.equal('identityDigest' in envelope.roles.retained, false);
    assert.match(envelope.roles.old.contentDigest, /^[0-9a-f]{64}$/);
    assert.match(envelope.roles.old.identityDigest, /^[0-9a-f]{64}$/);
    assert.notEqual(envelope.roles.old.contentDigest, envelope.roles.old.identityDigest);
    assert.equal(Object.isFrozen(envelope), true);
    const bytes = encodeManagedBaselineEnvelope(envelope);
    assert.ok(Buffer.isBuffer(bytes));
    const bytes2 = encodeManagedBaselineEnvelope(envelope);
    assert.equal(bytes.equals(bytes2), true);
    assert.equal(bytes.toString('utf8'), bytes2.toString('utf8'));
    const decoded = decodeManagedBaselineEnvelope(bytes);
    assert.deepEqual(decoded, envelope);
    assert.equal(encodeManagedBaselineEnvelope(decoded).equals(bytes), true);
    const validation = validateManagedBaselineEnvelope({ envelope: decoded, expectedPlan: PLAN });
    assert.equal(validation.status, 'managed_baseline_envelope_valid');
    assert.equal(validation.authorization, false);
    assert.equal(validation.publicationAuthorized, false);
    assert.equal(validation.startAuthorized, false);
    assert.equal(validation.noWrites, true);
    assert.deepEqual(build(pair, { managedRoot: manager }), envelope);
    assert.deepEqual(fs.readdirSync(a).sort(), ['empty', 'level.dat', 'region']);
    assert.deepEqual(fs.readdirSync(b).sort(), ['level.dat', 'world']);
  } finally { cleanup(manager); }
});

test('payload digest is domain-separated and canonical', async () => {
  const { manager, a, b, pair } = await fixture();
  try {
    const envelope = build(pair);
    const body = { ...envelope }; delete body.payloadDigest;
    const raw = canonicalJson(body);
    assert.equal(envelope.payloadDigest, sha(`${MANAGED_BASELINE_DOMAIN}\0${raw}`));
    assert.notEqual(envelope.payloadDigest, sha(raw));
  } finally { cleanup(manager); }
});

test('expected plan facts and lock IDs are exact', async () => {
  const { manager, a, b, pair } = await fixture();
  try {
    const envelope = build(pair);
    const wrong = (patch) => ({ ...PLAN, ...patch, lock: { ...PLAN.lock, ...(patch.lock ?? {}) } });
    for (const expected of [
      wrong({ instanceId: '00000000-0000-4000-8000-000000000099' }),
      wrong({ nonce: '00000000-0000-4000-8000-000000000098' }),
      wrong({ oldGenerationId: '00000000-0000-4000-8000-000000000097' }),
      wrong({ newGenerationId: '00000000-0000-4000-8000-000000000096' }),
      wrong({ oldReceiptId: 'receipt-other' }),
      wrong({ newReceiptId: 'receipt-other-2' }),
      wrong({ oldArtifactSha256: 'c'.repeat(64) }),
      wrong({ oldArtifactSize: 42_781_489 }),
      wrong({ newArtifactSha256: 'd'.repeat(64) }),
      wrong({ newArtifactSize: 51_437_499 }),
      wrong({ lock: { operationId: '00000000-0000-4000-8000-000000000095' } }),
      wrong({ lock: { purpose: 'core-write' } }),
    ]) {
      assert.throws(() => validateManagedBaselineEnvelope({ envelope, expectedPlan: expected }), (e) => e.code === 'MANAGED_BASELINE_PLAN_MISMATCH');
    }
    assert.throws(() => validateManagedBaselineEnvelope({ envelope, expectedPlan: { ...PLAN, lock: { ...PLAN.lock, purpose: 'bad' } } }), (e) => e.code === 'MANAGED_BASELINE_PLAN_INVALID');
  } finally { cleanup(manager); }
});

test('malformed domain/digest/bytes/authorization injection are rejected', async () => {
  const { manager, a, b, pair } = await fixture();
  try {
    const envelope = build(pair);
    const bytes = encodeManagedBaselineEnvelope(envelope);
    const text = bytes.toString('utf8');
    const spawn = (value) => Buffer.from(canonicalJson(value), 'utf8');
    assert.throws(() => decodeManagedBaselineEnvelope(Buffer.from(` ${text}`, 'utf8')), (e) => e.code === 'MANAGED_BASELINE_NOT_CANONICAL');
    assert.throws(() => decodeManagedBaselineEnvelope(Buffer.alloc(64 * 1024 + 1, 0x20)), (e) => e.code === 'MANAGED_BASELINE_LIMIT');
    assert.throws(() => decodeManagedBaselineEnvelope(Buffer.from('{', 'utf8')), (e) => e.code === 'MANAGED_BASELINE_DECODE_INVALID');
    const duplicate = text.replace('{"domain":', '{"domain":"evil","domain":');
    assert.throws(() => decodeManagedBaselineEnvelope(Buffer.from(duplicate, 'utf8')), (e) => ['MANAGED_BASELINE_NOT_CANONICAL', 'MANAGED_BASELINE_DOMAIN_INVALID'].includes(e.code));
    assert.throws(() => decodeManagedBaselineEnvelope(spawn({ ...envelope, domain: 'evil' })), (e) => e.code === 'MANAGED_BASELINE_DOMAIN_INVALID');
    assert.throws(() => decodeManagedBaselineEnvelope(spawn({ ...envelope, payloadDigest: '0'.repeat(64) })), (e) => e.code === 'MANAGED_BASELINE_DIGEST_MISMATCH');
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, authorization: true } }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, publicationAuthorized: true } }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, lock: { ...envelope.lock, operationId: LOCK_OP, purpose: 'core-write' } } }), (e) => e.code === 'MANAGED_BASELINE_LOCK_MISMATCH');
  } finally { cleanup(manager); }
});

test('plan/role/path malformed injection is rejected before any authorization', async () => {
  assert.throws(() => buildManagedBaselineEnvelope({ plan: { ...PLAN, oldGenerationId: NEW_GEN }, oldBaseline: {}, candidateBaseline: {} }), (e) => e.code === 'MANAGED_BASELINE_PLAN_INVALID');
  assert.throws(() => buildManagedBaselineEnvelope({ plan: { ...PLAN, oldReceiptId: 'x'.repeat(129) }, oldBaseline: {}, candidateBaseline: {} }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
  assert.throws(() => buildManagedBaselineEnvelope({ plan: { ...PLAN, oldArtifactSha256: 'not-sha' }, oldBaseline: {}, candidateBaseline: {} }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
  assert.throws(() => buildManagedBaselineEnvelope({ plan: { ...PLAN, newArtifactSize: 0 }, oldBaseline: {}, candidateBaseline: {} }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
  assert.throws(() => buildManagedBaselineEnvelope({ plan: { ...PLAN, newArtifactSize: 1_073_741_825 }, oldBaseline: {}, candidateBaseline: {} }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
  assert.throws(() => buildManagedBaselineEnvelope({ plan: { ...PLAN, lock: { ...PLAN.lock, purpose: 'other' } }, oldBaseline: {}, candidateBaseline: {} }), (e) => e.code === 'MANAGED_BASELINE_PLAN_INVALID');
  assert.throws(() => buildManagedBaselineEnvelope({ plan: PLAN, roles: ROLES, oldBaseline: {}, candidateBaseline: {} }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
});

test('malformed R91 baseline input, path collision, and content/identity digest injection are rejected', async () => {
  const { manager, a, b, pair } = await fixture();
  try {
    const badDigest = structuredClone(pair.old); badDigest.digest = '0'.repeat(64);
    assert.throws(() => build({ ...pair, old: badDigest }), (e) => e.code === 'MANAGED_BASELINE_INPUT_INVALID');
    const envelope = build(pair);
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, roles: { ...envelope.roles, old: { ...envelope.roles.old, relativePath: envelope.roles.candidate.relativePath } } } }), (e) => e.code === 'MANAGED_BASELINE_PATH_INVALID');
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, roles: { ...envelope.roles, old: { ...envelope.roles.old, contentDigest: 'not-sha' } } } }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, roles: { ...envelope.roles, candidate: { ...envelope.roles.candidate, identityDigest: 'f'.repeat(64) } } } }), (e) => e.code === 'MANAGED_BASELINE_DIGEST_MISMATCH');
  } finally { cleanup(manager); }
});

test('encode tree inputs are allocation-bounded before envelope allocation', async () => {
  const { manager, a, b, pair } = await fixture();
  try {
    const huge = structuredClone(pair.old);
    huge.entries = new Array(10_001).fill(null);
    huge.fileCount = 10_001; huge.dirCount = 0;
    assert.throws(() => buildManagedBaselineEnvelope({ plan: PLAN, oldBaseline: huge, candidateBaseline: pair.staging }), (e) => e.code === 'MANAGED_BASELINE_LIMIT');
  } finally { cleanup(manager); }
});

test('roles are derived from instance/nonce, retained has no baseline, and managedRoot binds baseline rootRealpath', async () => {
  const { manager, a, b, pair } = await fixture();
  const other = rootDir('other');
  try {
    const envelope = build(pair, { managedRoot: manager });
    assert.deepEqual(envelope.roles.old.relativePath, `instances/${INSTANCE}`);
    assert.deepEqual(envelope.roles.candidate.relativePath, `generation-staging/${INSTANCE}/${NONCE}`);
    assert.deepEqual(envelope.roles.retained.relativePath, `generations/${INSTANCE}/old-${NONCE}`);
    assert.equal('files' in envelope.roles.retained, false);
    assert.throws(() => build(pair, { managedRoot: other }), (e) => e.code === 'MANAGED_BASELINE_BASELINE_ROOT_MISMATCH');
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, roles: { ...envelope.roles, candidate: { ...envelope.roles.candidate, relativePath: `generation-staging/${INSTANCE}/other` } } } }), (e) => e.code === 'MANAGED_BASELINE_ROLE_PATH_MISMATCH');
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, roles: { ...envelope.roles, retained: { ...envelope.roles.retained, relativePath: `generations/${INSTANCE}/old-other` } } } }), (e) => e.code === 'MANAGED_BASELINE_ROLE_PATH_MISMATCH');
    const { retained, ...withoutRetained } = envelope.roles;
    assert.throws(() => validateManagedBaselineEnvelope({ envelope: { ...envelope, roles: withoutRetained } }), (e) => e.code === 'MANAGED_BASELINE_SCHEMA_INVALID');
  } finally { cleanup(manager, other); }
});
