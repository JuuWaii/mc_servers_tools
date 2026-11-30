import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { collectGenerationPairBaseline } from '../runtime/generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { persistGenerationBindingRecord, readGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const H = (x) => x.repeat(64).slice(0, 64);
const INSTANCE = U(1); const NONCE = U(2); const MIGRATION = U(3); const OLD_GEN = U(4); const NEW_GEN = U(5); const LOCK_OP = U(6);
const OLD_ART = H('a'); const NEW_ART = H('b'); const INTENT = H('c');
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r93-store-'))); }
function makeTree(root, files, dirs = []) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const d of dirs) fs.mkdirSync(path.join(root, d), { recursive: true, mode: 0o700 });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, rel), content, { mode: 0o600 });
  }
}
async function fixture() {
  const base = temp(); const manager = path.join(base, 'manager'); const dataDir = path.join(base, 'data'); fs.mkdirSync(dataDir);
  const oldRoot = path.join(manager, 'instances', INSTANCE);
  const candidateRoot = path.join(manager, 'generation-staging', INSTANCE, NONCE);
  makeTree(oldRoot, { 'level.dat': 'old', 'region/r.0.0.mca': 'region' }, ['empty']);
  makeTree(candidateRoot, { 'level.dat': 'candidate' }, ['world/empty']);
  const pair = await collectGenerationPairBaseline({ oldRoot, stagingRoot: candidateRoot });
  const plan = Object.freeze({
    instanceId: INSTANCE, nonce: NONCE, oldGenerationId: OLD_GEN, newGenerationId: NEW_GEN,
    oldReceiptId: 'old-receipt', oldArtifactSha256: OLD_ART, oldArtifactSize: 1_000,
    newReceiptId: 'new-receipt', newArtifactSha256: NEW_ART, newArtifactSize: 2_000,
    lock: Object.freeze({ operationId: LOCK_OP, purpose: 'core-write' }),
  });
  const envelope = buildManagedBaselineEnvelope({ plan, oldBaseline: pair.old, candidateBaseline: pair.staging, managedRoot: manager });
  const record = buildGenerationBindingRecord({ migrationId: MIGRATION, intentSha256: INTENT, envelope });
  const db = openDatabase(path.join(base, 'db/mc001.sqlite'), MIGRATIONS);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r93-store' });
  const lock = await locks.acquire(INSTANCE, { purpose: 'core-write', operationId: LOCK_OP });
  return { base, manager, dataDir, pair, plan, envelope, record, db, locks, lockToken: lock.ownerToken };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }
function finalOf(f) { return path.join(f.dataDir, 'generation-bindings', INSTANCE, `${NONCE}.json`); }

test('persist outer record no-clobber, canonical 0444, fsync result, lease before/after; cold read non-authorizing', async () => {
  const f = await fixture();
  try {
    const out = persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: f.locks, lockToken: f.lockToken, createParents: true });
    assert.equal(out.status, 'persisted');
    assert.equal(out.relativePath, `generation-bindings/${INSTANCE}/${NONCE}.json`);
    assert.equal(out.migrationId, MIGRATION); assert.equal(out.intentSha256, INTENT);
    assert.equal(out.replaced, false); assert.equal(out.fsyncFile, true); assert.equal(out.fsyncDir, true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    const final = finalOf(f); assert.equal(fs.existsSync(final), true);
    const st = fs.lstatSync(final); assert.equal(st.mode & 0o777, 0o444); assert.equal(st.nlink, 1);
    const bytes = fs.readFileSync(final); assert.deepEqual(bytes, encodeGenerationBindingRecord(f.record));
    assert.equal(out.recordSha256, createHash('sha256').update(bytes).digest('hex'));
    const mtime = st.mtimeMs;
    const again = persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: f.locks, lockToken: f.lockToken, createParents: true });
    assert.equal(again.status, 'already_persisted'); assert.equal(again.replaced, false); assert.equal(fs.lstatSync(final).mtimeMs, mtime);
    const cold = readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, expectedMigrationId: MIGRATION, expectedIntentSha256: INTENT, expectedPlan: f.plan });
    assert.equal(cold.status, 'binding_record_read'); assert.equal(cold.leaseHeld, false); assert.equal(cold.noWrites, true);
    assert.equal(cold.authorization, false); assert.equal(cold.publicationAuthorized, false); assert.equal(cold.startAuthorized, false);
    assert.deepEqual(cold.record, f.record);
    assert.equal(Object.hasOwn(cold, 'fsyncFile'), false); assert.equal(Object.hasOwn(cold, 'fsyncDir'), false);
    const leased = readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, expectedMigrationId: MIGRATION, expectedIntentSha256: INTENT, expectedPlan: f.plan, locks: f.locks, lockToken: f.lockToken });
    assert.equal(leased.status, 'binding_record_read'); assert.equal(leased.leaseHeld, true);
    assert.throws(() => readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, expectedIntentSha256: H('e') }), (e) => e.code === 'BINDING_RECORD_INTENT_SHA_MISMATCH');
    assert.throws(() => readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, expectedMigrationId: U(99) }), (e) => e.code === 'BINDING_RECORD_MIGRATION_MISMATCH');
  } finally { cleanup(f); }
});

test('default refuses absent parents; test harness createParents creates only fixed 0700 path', async () => {
  const f = await fixture();
  try {
    assert.throws(() => persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'BINDING_STORE_PARENT_ABSENT');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'generation-bindings')), false);
    const out = persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: f.locks, lockToken: f.lockToken, createParents: true });
    assert.equal(out.status, 'persisted');
    const b = fs.lstatSync(path.join(f.dataDir, 'generation-bindings')); const i = fs.lstatSync(path.dirname(finalOf(f)));
    assert.equal(b.mode & 0o777, 0o700); assert.equal(i.mode & 0o777, 0o700);
  } finally { cleanup(f); }
});

test('no-clobber: different outer record, corrupt final, symlink parent, crash temp all refused without replacement', async () => {
  const f = await fixture();
  try {
    const out = persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: f.locks, lockToken: f.lockToken, createParents: true });
    const final = finalOf(f); const before = fs.readFileSync(final);
    const other = buildGenerationBindingRecord({ migrationId: MIGRATION, intentSha256: H('d'), envelope: f.envelope });
    assert.throws(() => persistGenerationBindingRecord({ dataDir: f.dataDir, record: other, locks: f.locks, lockToken: f.lockToken, createParents: true }), (e) => e.code === 'BINDING_STORE_NO_CLOBBER');
    assert.deepEqual(fs.readFileSync(final), before);
    fs.chmodSync(final, 0o644); fs.writeFileSync(final, 'corrupt');
    assert.throws(() => readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE }), (e) => ['BINDING_STORE_CORRUPT', 'BINDING_RECORD_NOT_CANONICAL', 'BINDING_RECORD_DECODE_INVALID'].includes(e.code));
    fs.rmSync(final); fs.rmdirSync(path.dirname(final)); fs.rmdirSync(path.join(f.dataDir, 'generation-bindings'));
    fs.symlinkSync(f.manager, path.join(f.dataDir, 'generation-bindings'));
    assert.throws(() => persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: f.locks, lockToken: f.lockToken, createParents: true }), (e) => e.code === 'BINDING_STORE_PARENT_UNSAFE');
  } finally { cleanup(f); }
  const g = await fixture();
  try {
    const instanceDir = path.join(g.dataDir, 'generation-bindings', INSTANCE); fs.mkdirSync(instanceDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(instanceDir, '.binding-tmp-crash.tmp'), 'leftover');
    assert.throws(() => persistGenerationBindingRecord({ dataDir: g.dataDir, record: g.record, locks: g.locks, lockToken: g.lockToken, createParents: true }), (e) => e.code === 'BINDING_STORE_CRASH_LEFTOVER');
    assert.equal(fs.existsSync(finalOf(g)), false);
  } finally { cleanup(g); }
});

test('lease lost after durable link throws residual final retained; never removes final; cold reread works', async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const wrapper = { assertOwned(...args) { calls += 1; if (calls > 1) throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); return f.locks.assertOwned(...args); } };
    assert.throws(() => persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: wrapper, lockToken: f.lockToken, createParents: true }), (e) => e.code === 'BINDING_STORE_LEASE_LOST_FINAL_RETAINED' && e.finalRetained === true);
    const final = finalOf(f); assert.equal(fs.existsSync(final), true); assert.ok(fs.lstatSync(final).nlink >= 1);
    assert.deepEqual(fs.readFileSync(final), encodeGenerationBindingRecord(f.record), 'final retained exact record');
    const cold = readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, expectedMigrationId: MIGRATION, expectedIntentSha256: INTENT, expectedPlan: f.plan });
    assert.equal(cold.status, 'binding_record_read'); assert.deepEqual(cold.record, f.record);
  } finally { cleanup(f); }
});

test('lease loss before durable link creates nothing; outer codec malformed injection rejected', async () => {
  const f = await fixture();
  try {
    const wrapper = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
    assert.throws(() => persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.record, locks: wrapper, lockToken: f.lockToken, createParents: true }), (e) => e.code === 'BINDING_STORE_LOCK_LOST');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'generation-bindings')), false);
    const bytes = encodeGenerationBindingRecord(f.record);
    assert.equal(readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE }).status, 'not_found');
    assert.throws(() => encodeGenerationBindingRecord({ ...f.record, authorization: true }), (e) => e.code === 'BINDING_RECORD_SCHEMA_INVALID');
    const parsed = JSON.parse(bytes.toString('utf8'));
    assert.equal(readGenerationBindingRecord({ dataDir: f.dataDir, instanceId: INSTANCE, nonce: NONCE, expectedIntentSha256: H('e') }).status, 'not_found');
    assert.equal(parsed.schemaVersion, 1);
  } finally { cleanup(f); }
});

test('outer record payloadDigest is computed and tamper is rejected', async () => {
  const f = await fixture();
  try {
    assert.match(f.record.payloadDigest, /^[0-9a-f]{64}$/);
    assert.equal(Object.isFrozen(f.record), true);
    const encoded = encodeGenerationBindingRecord(f.record);
    assert.ok(encoded.length > 0);
    const tampered = { ...f.record, payloadDigest: '0'.repeat(64) };
    assert.throws(() => encodeGenerationBindingRecord(tampered), (e) => e.code === 'BINDING_RECORD_DIGEST_MISMATCH');
    const reordered = { ...f.record, payloadDigest: f.record.payloadDigest };
    assert.deepEqual(encodeGenerationBindingRecord(reordered), encoded);
  } finally { cleanup(f); }
});
