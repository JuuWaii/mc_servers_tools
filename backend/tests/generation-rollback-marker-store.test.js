import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { buildManagedRollbackCompletion, encodeManagedRollbackCompletion } from '../runtime/generation-managed-rollback-completion.js';
import { persistManagedRollbackMarker, readManagedRollbackMarker } from '../runtime/generation-rollback-marker-store.js';
import { persistGenerationBindingRecord } from '../runtime/generation-binding-record-store.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const TERMINAL = U(11);
const LOCK = Object.freeze({ operationId: TERMINAL, purpose: 'core-write' });
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r95-marker-'))); }
function baseline(rootRel, size, hash, ino) {
  const entries = [{ rel: 'server/server.jar', type: 'file', size, sha256: hash, dev: 1, ino, mode: 0o100644, nlink: 1, mtimeMs: 1, ctimeMs: 1 }];
  return { schemaVersion: 1, kind: 'generation-tree-rollback-baseline', entries, fileCount: 1, dirCount: 0, totalBytes: size,
    rootIdentity: { dev: 1, ino, mode: 0o40755, nlink: 2, mtimeMs: 1, ctimeMs: 1 }, rootRealpath: `/data/${rootRel}`,
    digest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, entries })).digest('hex') };
}
function completionFixture({ lastPhase = 'old_moved' } = {}) {
  const p = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: U(5), newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan: p,
    oldBaseline: baseline(`instances/${p.instanceId}`, 10, SHA('a'), 100),
    candidateBaseline: baseline(`generation-staging/${p.instanceId}/${p.nonce}`, 20, SHA('b'), 101) });
  const record = buildGenerationBindingRecord({ migrationId: U(10), intentSha256: SHA('c'), envelope });
  const recordBytes = encodeGenerationBindingRecord(record);
  const recordSha256 = createHash('sha256').update(recordBytes).digest('hex');
  const journal = { intentSha256: SHA('c'), lastPhaseSha256: SHA('d'), lastPhase };
  const db = { migrationId: U(10), operationId: TERMINAL, migrationState: 'prepared', txnPhase: 'trial_attested', commitNonce: null, oldReceipt: { id: p.oldReceiptId, artifactSha256: SHA('a'), artifactSize: 10 }, processRows: 0 };
  const observed = {
    active: { contentDigest: envelope.roles.old.contentDigest, identityDigest: envelope.roles.old.identityDigest },
    candidate: { contentDigest: envelope.roles.candidate.contentDigest, identityDigest: envelope.roles.candidate.identityDigest },
    retained: null,
  };
  const completion = buildManagedRollbackCompletion({ recordBytes, journal, db, observed, terminalRollbackOperationId: TERMINAL });
  return { p, record, recordBytes, recordSha256, completion, encoded: encodeManagedRollbackCompletion(completion.record) };
}
function fixture() {
  const base = temp(); const dataDir = path.join(base, 'data'); fs.mkdirSync(dataDir);
  const completion = completionFixture();
  const db = openDatabase(path.join(base, 'db/mc001.sqlite'), MIGRATIONS);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r95-marker' });
  return { base, dataDir, completion, db, locks, lock: LOCK, instanceId: completion.completion.record.instanceId, nonce: completion.completion.record.nonce };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }
function markerPath(f) { return path.join(f.dataDir, 'generation-bindings', f.instanceId, `${f.nonce}.rollback.json`); }
async function acquire(f) { return f.locks.acquire(f.instanceId, { purpose: LOCK.purpose, operationId: LOCK.operationId }); }
async function bind(f) {
  const lock = await acquire(f);
  persistGenerationBindingRecord({ dataDir: f.dataDir, record: f.completion.record, locks: f.locks, lockToken: lock.ownerToken, createParents: true });
  return lock;
}

test('persist marker fixed .rollback.json, no-clobber/0444/fsync, cold read non-authorizing', async () => {
  const f = fixture();
  try {
    const lock = await bind(f);
    const out = persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock, createParents: true });
    assert.equal(out.status, 'persisted');
    assert.equal(out.relativePath, `generation-bindings/${f.instanceId}/${f.nonce}.rollback.json`);
    assert.equal(out.fsyncFile, true); assert.equal(out.fsyncDir, true); assert.equal(out.replaced, false);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    const final = markerPath(f); assert.equal(fs.existsSync(final), true);
    const st = fs.lstatSync(final); assert.equal(st.mode & 0o777, 0o444); assert.equal(st.nlink, 1);
    assert.deepEqual(fs.readFileSync(final), f.completion.encoded.bytes);
    assert.equal(out.markerSha256, createHash('sha256').update(f.completion.encoded.bytes).digest('hex'));
    assert.equal(out.digest, f.completion.completion.digest);
    const mtime = st.mtimeMs;
    const again = persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock, createParents: true });
    assert.equal(again.status, 'already_persisted'); assert.equal(again.replaced, false); assert.equal(fs.lstatSync(final).mtimeMs, mtime);
    const cold = readManagedRollbackMarker({ dataDir: f.dataDir, instanceId: f.instanceId, nonce: f.nonce });
    assert.equal(cold.status, 'rollback_marker_read'); assert.equal(cold.leaseHeld, false); assert.equal(cold.noWrites, true);
    assert.equal(cold.authorization, false); assert.equal(cold.publicationAuthorized, false); assert.equal(cold.startAuthorized, false);
    assert.deepEqual(cold.record, f.completion.completion.record);
    assert.equal(Object.hasOwn(cold, 'fsyncFile'), false); assert.equal(Object.hasOwn(cold, 'fsyncDir'), false);
    const leased = readManagedRollbackMarker({ dataDir: f.dataDir, instanceId: f.instanceId, nonce: f.nonce, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock });
    assert.equal(leased.status, 'rollback_marker_read'); assert.equal(leased.leaseHeld, true);
  } finally { cleanup(f); }
});

test('default refuses absent parent; createParents creates only fixed 0700 path', async () => {
  const f = fixture();
  try {
    const lock = await acquire(f);
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock }), (e) => e.code === 'ROLLBACK_MARKER_PREVIOUS_BINDING_MISSING' || e.code === 'ROLLBACK_MARKER_PARENT_ABSENT');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'generation-bindings')), false);
    await lock.release();
    const lock2 = await bind(f);
    const out = persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock2.ownerToken, lock: f.lock, createParents: true });
    assert.equal(out.status, 'persisted');
    assert.equal(fs.lstatSync(path.join(f.dataDir, 'generation-bindings')).mode & 0o777, 0o700);
  } finally { cleanup(f); }
});

test('no-clobber different completion, corrupt marker, symlink parent refused', async () => {
  const f = fixture();
  try {
    const lock = await bind(f);
    const out = persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock, createParents: true });
    const final = markerPath(f); const before = fs.readFileSync(final);
    const other = completionFixture({ lastPhase: 'new_installed' });
    assert.notDeepEqual(other.completion.record, f.completion.record);
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: other.completion, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock, createParents: true }), (e) => e.code === 'ROLLBACK_MARKER_NO_CLOBBER');
    assert.deepEqual(fs.readFileSync(final), before);
    fs.chmodSync(final, 0o644); fs.writeFileSync(final, 'corrupt');
    assert.throws(() => readManagedRollbackMarker({ dataDir: f.dataDir, instanceId: f.instanceId, nonce: f.nonce }), (e) => ['ROLLBACK_MARKER_CORRUPT', 'ROLLBACK_COMPLETION_NONCANONICAL', 'ROLLBACK_COMPLETION_BYTES_REQUIRED', 'ROLLBACK_COMPLETION_LIMIT'].includes(e.code));
    fs.rmSync(path.join(f.dataDir, 'generation-bindings'), { recursive: true, force: true });
    fs.symlinkSync(f.base, path.join(f.dataDir, 'generation-bindings'));
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock, createParents: true }), (e) => e.code === 'ROLLBACK_MARKER_PARENT_UNSAFE');
  } finally { cleanup(f); }
});

test('post-link lease loss returns residual final retained; cold reread works', async () => {
  const f = fixture();
  try {
    const lock = await bind(f);
    let calls = 0;
    const wrapper = { assertOwned(...args) { calls += 1; if (calls > 1) throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); return f.locks.assertOwned(...args); } };
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: wrapper, lockToken: lock.ownerToken, lock: f.lock, createParents: true }), (e) => e.code === 'ROLLBACK_MARKER_LEASE_LOST_FINAL_RETAINED' && e.finalRetained === true);
    const final = markerPath(f); assert.equal(fs.existsSync(final), true);
    assert.deepEqual(fs.readFileSync(final), f.completion.encoded.bytes);
    const cold = readManagedRollbackMarker({ dataDir: f.dataDir, instanceId: f.instanceId, nonce: f.nonce });
    assert.equal(cold.status, 'rollback_marker_read'); assert.deepEqual(cold.record, f.completion.completion.record);
  } finally { cleanup(f); }
});

test('pre-lease loss creates nothing; malformed completion/bytes rejected', async () => {
  const f = fixture();
  try {
    const wrapper = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: wrapper, lockToken: 'x', lock: f.lock, createParents: true }), (e) => e.code === 'ROLLBACK_MARKER_LOCK_LOST');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'generation-bindings')), false);
    assert.equal(readManagedRollbackMarker({ dataDir: f.dataDir, instanceId: f.instanceId, nonce: f.nonce }).status, 'not_found');
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: { bytes: Buffer.from('{}') }, locks: f.locks, lockToken: 'x', lock: f.lock, createParents: true }), (e) => ['ROLLBACK_COMPLETION_NONCANONICAL', 'ROLLBACK_COMPLETION_SCHEMA_INVALID', 'ROLLBACK_COMPLETION_LIMIT'].includes(e.code));
  } finally { cleanup(f); }
});

test('terminal operation/purpose exact; previous binding must exist with actual sha; cold marker independent', async () => {
  const f = fixture();
  try {
    const lock = await acquire(f);
    const wrongTerminal = { ...f.lock, operationId: U(12) };
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: wrongTerminal, createParents: true }), (e) => e.code === 'ROLLBACK_MARKER_TERMINAL_OPERATION_MISMATCH');
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: { ...f.lock, purpose: 'start' }, createParents: true }), (e) => e.code === 'ROLLBACK_MARKER_LOCK_FACTS_INVALID');
    assert.throws(() => persistManagedRollbackMarker({ dataDir: f.dataDir, completion: f.completion.completion, locks: f.locks, lockToken: lock.ownerToken, lock: f.lock, createParents: true }), (e) => e.code === 'ROLLBACK_MARKER_PREVIOUS_BINDING_MISSING');
    assert.equal(fs.existsSync(markerPath(f)), false);
  } finally { cleanup(f); }

  const g = fixture();
  try {
    const lock = await bind(g);
    persistManagedRollbackMarker({ dataDir: g.dataDir, completion: g.completion.completion, locks: g.locks, lockToken: lock.ownerToken, lock: g.lock });
    fs.unlinkSync(path.join(g.dataDir, 'generation-bindings', g.instanceId, `${g.nonce}.json`));
    const cold = readManagedRollbackMarker({ dataDir: g.dataDir, instanceId: g.instanceId, nonce: g.nonce });
    assert.equal(cold.status, 'rollback_marker_read');
    assert.equal(cold.authority, false); assert.equal(cold.bindingVerified, false);
    assert.deepEqual(cold.previousBinding, { expectedRecordSha256: g.completion.completion.record.recordSha256, verified: false });
  } finally { cleanup(g); }

  const h = fixture();
  try {
    const lock = await bind(h);
    const other = completionFixture({ lastPhase: 'new_installed' });
    const bindingFile = path.join(h.dataDir, 'generation-bindings', h.instanceId, `${h.nonce}.json`);
    const otherBinding = buildGenerationBindingRecord({ migrationId: U(20), intentSha256: other.record.intentSha256, envelope: other.record.envelope });
    fs.chmodSync(bindingFile, 0o644); fs.writeFileSync(bindingFile, encodeGenerationBindingRecord(otherBinding)); fs.chmodSync(bindingFile, 0o444);
    assert.throws(() => persistManagedRollbackMarker({ dataDir: h.dataDir, completion: h.completion.completion, locks: h.locks, lockToken: lock.ownerToken, lock: h.lock }), (e) => e.code === 'ROLLBACK_MARKER_PREVIOUS_BINDING_SHA_MISMATCH');
    assert.equal(fs.existsSync(markerPath(h)), false);
  } finally { cleanup(h); }
});
