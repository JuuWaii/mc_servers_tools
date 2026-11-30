import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildManagedBaselineEnvelope } from '../runtime/generation-managed-baseline-envelope.js';
import { buildGenerationBindingRecord, encodeGenerationBindingRecord } from '../runtime/generation-binding-record-codec.js';
import { buildManagedRollbackCompletion, encodeManagedRollbackCompletion, decodeManagedRollbackCompletion } from '../runtime/generation-managed-rollback-completion.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
const LOCK = { operationId: U(12), purpose: 'core-write' };
const TERMINAL = LOCK.operationId;
function baseline(rootRel, size, hash, ino) {
  const entries = [{ rel: 'server/server.jar', type: 'file', size, sha256: hash, dev: 1, ino, mode: 0o100644, nlink: 1, mtimeMs: 1, ctimeMs: 1 }];
  return { schemaVersion: 1, kind: 'generation-tree-rollback-baseline', entries, fileCount: 1, dirCount: 0, totalBytes: size,
    rootIdentity: { dev: 1, ino, mode: 0o40755, nlink: 2, mtimeMs: 1, ctimeMs: 1 }, rootRealpath: `/data/${rootRel}`,
    digest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, entries })).digest('hex') };
}
function fixture() {
  const p = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), oldArtifactSha256: SHA('a'), oldArtifactSize: 10, newReceiptId: U(5), newArtifactSha256: SHA('b'), newArtifactSize: 20, lock: LOCK };
  const envelope = buildManagedBaselineEnvelope({ plan: p,
    oldBaseline: baseline(`instances/${p.instanceId}`, 10, SHA('a'), 100),
    candidateBaseline: baseline(`generation-staging/${p.instanceId}/${p.nonce}`, 20, SHA('b'), 101) });
  const record = buildGenerationBindingRecord({ migrationId: U(10), intentSha256: SHA('c'), envelope });
  const bytes = encodeGenerationBindingRecord(record);
  const recordSha256 = createHash('sha256').update(bytes).digest('hex');
  const journal = { intentSha256: SHA('c'), lastPhaseSha256: SHA('d'), lastPhase: 'new_installed' };
  const db = { migrationId: U(10), operationId: TERMINAL, migrationState: 'prepared', txnPhase: 'trial_attested', commitNonce: null, oldReceipt: { id: p.oldReceiptId, artifactSha256: SHA('a'), artifactSize: 10 }, processRows: 0 };
  const observed = {
    active: { contentDigest: envelope.roles.old.contentDigest, identityDigest: envelope.roles.old.identityDigest },
    candidate: { contentDigest: envelope.roles.candidate.contentDigest, identityDigest: envelope.roles.candidate.identityDigest },
    retained: null,
  };
  return { p, envelope, record, bytes, recordSha256, journal, db, observed, terminal: TERMINAL };
}
test('Round95 rollback completion binds record/intent/last phase/old DB/sides; canonical non-authorizing', () => {
  const f = fixture();
  const out = buildManagedRollbackCompletion({ recordBytes: f.bytes, journal: f.journal, db: f.db, observed: f.observed, terminalRollbackOperationId: f.terminal, terminalRollbackOperationId: f.terminal });
  assert.equal(out.record.recordSha256, f.recordSha256); assert.equal(out.record.intentSha256, SHA('c')); assert.equal(out.record.lastPhaseSha256, SHA('d'));
  assert.equal(out.record.lastPhase, 'new_installed'); assert.equal(out.record.instanceId, U(1)); assert.equal(out.record.migrationId, U(10)); assert.equal(out.record.nonce, U(9));
  assert.deepEqual(out.record.old, { generationId: U(2), receiptId: U(4), contentDigest: f.envelope.roles.old.contentDigest, identityDigest: f.envelope.roles.old.identityDigest });
  assert.equal(out.record.db.commitNonce, null); assert.equal(out.record.flags.forwardJournalAppended, false);
  assert.equal(out.authorization, false); assert.equal(out.startAuthorized, false); assert.equal(out.recoveryAuthorized, false); assert.equal(out.noWrites, true);
  const encoded = encodeManagedRollbackCompletion(out.record);
  const decoded = decodeManagedRollbackCompletion(encoded.bytes);
  assert.deepEqual(decoded.record, out.record); assert.equal(decoded.authorization, false); assert.equal(decoded.startAuthorized, false);
  const viaStorage = buildManagedRollbackCompletion({ record: f.record, recordSha256: f.recordSha256, journal: f.journal, db: f.db, observed: f.observed, terminalRollbackOperationId: f.terminal, terminalRollbackOperationId: f.terminal });
  assert.deepEqual(viaStorage.record, out.record);
  console.log('ROUND95-ROLLBACK-COMPLETE ' + JSON.stringify({ recordSha: true, intentSha: true, lastPhaseSha: true, oldDb: true, sidesExact: true, authorization: false }));
});
test('Round95 rejects record/intent/phase/db/receipt/side/process/digest forgery', () => {
  const f = fixture();
  const call = (over = {}) => buildManagedRollbackCompletion({ recordBytes: f.bytes, journal: f.journal, db: f.db, observed: f.observed, terminalRollbackOperationId: f.terminal, ...over });
  assert.throws(() => call({ recordBytes: null, record: f.record, recordSha256: SHA('e') }), (e) => e.code === 'ROLLBACK_COMPLETION_RECORD_SHA_MISMATCH');
  assert.throws(() => call({ journal: { ...f.journal, intentSha256: SHA('e') } }), (e) => e.code === 'ROLLBACK_COMPLETION_INTENT_MISMATCH');
  assert.throws(() => call({ journal: { ...f.journal, lastPhase: 'db_committed' } }), (e) => e.code === 'ROLLBACK_COMPLETION_PHASE_INVALID');
  assert.throws(() => call({ db: { ...f.db, txnPhase: 'receipt_committed' } }), (e) => e.code === 'ROLLBACK_COMPLETION_DB_NOT_OLD');
  assert.throws(() => call({ db: { ...f.db, oldReceipt: { ...f.db.oldReceipt, id: U(99) } } }), (e) => e.code === 'ROLLBACK_COMPLETION_OLD_DB_RECEIPT_MISMATCH');
  assert.throws(() => call({ observed: { ...f.observed, active: { ...f.observed.active, contentDigest: SHA('f') } } }), (e) => e.code === 'ROLLBACK_COMPLETION_OLD_SIDE_MISMATCH');
  assert.throws(() => call({ observed: { ...f.observed, candidate: { ...f.observed.candidate, identityDigest: SHA('f') } } }), (e) => e.code === 'ROLLBACK_COMPLETION_CANDIDATE_SIDE_MISMATCH');
  assert.throws(() => call({ observed: { ...f.observed, retained: f.observed.active } }), (e) => e.code === 'ROLLBACK_COMPLETION_RETAINED_PRESENT');
  assert.throws(() => call({ db: { ...f.db, processRows: 1 } }), (e) => e.code === 'ROLLBACK_COMPLETION_PROCESS_PRESENT');
  const out = call();
  const enc = encodeManagedRollbackCompletion(out.record).bytes;
  const text = enc.toString('utf8'); const parsed = JSON.parse(text); parsed.old.contentDigest = SHA('f');
  assert.throws(() => decodeManagedRollbackCompletion(Buffer.from(JSON.stringify(parsed) + '\n')), (e) => e.code === 'ROLLBACK_COMPLETION_DIGEST_MISMATCH');
  assert.throws(() => decodeManagedRollbackCompletion(Buffer.from(text.replace('\n', '\n '))), (e) => e.code === 'ROLLBACK_COMPLETION_NONCANONICAL');
});

test('Round95 requires switched phase/terminal operation/migration binding', () => {
  const f = fixture();
  assert.throws(() => buildManagedRollbackCompletion({ recordBytes: f.bytes, journal: f.journal, db: f.db, observed: f.observed }), (e) => e.code === 'ROLLBACK_COMPLETION_SCHEMA_INVALID');
  assert.throws(() => buildManagedRollbackCompletion({ recordBytes: f.bytes, journal: { ...f.journal, lastPhase: 'prepared' }, db: f.db, observed: f.observed, terminalRollbackOperationId: f.terminal }), (e) => e.code === 'ROLLBACK_COMPLETION_PHASE_INVALID');
  assert.throws(() => buildManagedRollbackCompletion({ recordBytes: f.bytes, journal: f.journal, db: { ...f.db, migrationId: U(99) }, observed: f.observed, terminalRollbackOperationId: f.terminal }), (e) => e.code === 'ROLLBACK_COMPLETION_DB_MIGRATION_MISMATCH');
  assert.throws(() => buildManagedRollbackCompletion({ recordBytes: f.bytes, journal: f.journal, db: { ...f.db, operationId: U(99) }, observed: f.observed, terminalRollbackOperationId: f.terminal }), (e) => e.code === 'ROLLBACK_COMPLETION_DB_OPERATION_MISMATCH');
  assert.throws(() => buildManagedRollbackCompletion({ recordBytes: f.bytes, journal: f.journal, db: f.db, observed: f.observed, terminalRollbackOperationId: U(99) }), (e) => e.code === 'ROLLBACK_COMPLETION_TERMINAL_NOT_PLAN_LOCK');
});
