// R95 private exact rollback-completion completion record/codec. It is separate
// from the ordered forward generation journal: no phase append, no write, no
// start/publication/recovery authority. It binds the persisted R93 record SHA,
// intent SHA, last forward-phase SHA, observed old/candidate identity+content,
// and old (unmoved) DB facts.
import { createHash } from 'node:crypto';
import { decodeGenerationBindingRecord, encodeGenerationBindingRecord, validateGenerationBindingRecord } from './generation-binding-record-codec.js';

const DOMAIN = 'mc001:managed-generation-rollback-completion.v1';
const KIND = 'managed-generation-rollback-completion';
const MAX_BYTES = 64 * 1024;
const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FORWARD_PHASES = new Set(['old_moved', 'new_installed']);
const COMPLETION_KEYS = ['schemaVersion', 'kind', 'domain', 'recordSha256', 'intentSha256', 'lastPhaseSha256', 'lastPhase', 'terminalRollbackOperationId', 'instanceId', 'migrationId', 'nonce', 'old', 'candidate', 'db', 'flags', 'digest'];
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function exact(obj, keys, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('ROLLBACK_COMPLETION_SCHEMA_INVALID', `${label} 必须是 object`);
  for (const k of Object.keys(obj)) if (!keys.includes(k)) fail('ROLLBACK_COMPLETION_SCHEMA_INVALID', `${label} 未知字段 ${k}`);
  for (const k of keys) if (!(k in obj)) fail('ROLLBACK_COMPLETION_SCHEMA_INVALID', `${label} 缺字段 ${k}`);
}
function sha(v, label) { if (typeof v !== 'string' || !SHA_RE.test(v)) fail('ROLLBACK_COMPLETION_SCHEMA_INVALID', `${label} sha256 非法`); }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('ROLLBACK_COMPLETION_SCHEMA_INVALID', `${label} UUID 非法`); }
function positiveInt(v, label) { if (!Number.isInteger(v) || v <= 0) fail('ROLLBACK_COMPLETION_SCHEMA_INVALID', `${label} 必须正整数`); }
function digestObj(v, label) {
  exact(v, ['contentDigest', 'identityDigest'], label);
  sha(v.contentDigest, `${label}.contentDigest`); sha(v.identityDigest, `${label}.identityDigest`);
  return { contentDigest: v.contentDigest, identityDigest: v.identityDigest };
}
function roleDigest(role) { return { contentDigest: role.contentDigest, identityDigest: role.identityDigest }; }
function same(a, b) { return a.contentDigest === b.contentDigest && a.identityDigest === b.identityDigest; }
function canonicalJson(v) { return JSON.stringify(v); }
function digestOf(body) { return createHash('sha256').update(DOMAIN).update('\0').update(canonicalJson(body)).digest('hex'); }
function bytesOf(input) {
  if (Buffer.isBuffer(input)) return Buffer.from(input);
  if (input instanceof Uint8Array) return Buffer.from(input);
  return null;
}
function resolveRecordSource({ recordBytes, record, recordSha256 }) {
  if (recordBytes !== undefined && recordBytes !== null && (record !== undefined || recordSha256 !== undefined)) {
    fail('ROLLBACK_COMPLETION_RECORD_AMBIGUOUS', '不能同时给 recordBytes 和 {record,recordSha256}');
  }
  if (recordBytes !== undefined && recordBytes !== null) {
    const bytes = bytesOf(recordBytes);
    if (!bytes) fail('ROLLBACK_COMPLETION_RECORD_REQUIRED', 'recordBytes 必须是 Buffer');
    const decoded = decodeGenerationBindingRecord(bytes);
    return { record: decoded, recordSha256: createHash('sha256').update(bytes).digest('hex') };
  }
  if (record !== undefined && recordSha256 !== undefined) {
    exact({ record, recordSha256 }, ['record', 'recordSha256'], 'recordSource');
    validateGenerationBindingRecord({ record });
    const bytes = encodeGenerationBindingRecord(record);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (recordSha256 !== actual) fail('ROLLBACK_COMPLETION_RECORD_SHA_MISMATCH', 'recordSha256 与 canonical record 不一致');
    return { record, recordSha256 };
  }
  fail('ROLLBACK_COMPLETION_RECORD_REQUIRED', '需要 recordBytes 或 {record,recordSha256}');
}
function buildBody({ record, recordSha256, journal, db, observed, terminalRollbackOperationId }) {
  exact(journal, ['intentSha256', 'lastPhaseSha256', 'lastPhase'], 'journal');
  sha(journal.intentSha256, 'journal.intentSha256'); sha(journal.lastPhaseSha256, 'journal.lastPhaseSha256');
  if (!FORWARD_PHASES.has(journal.lastPhase)) fail('ROLLBACK_COMPLETION_PHASE_INVALID', 'lastPhase 必须 old_moved/new_installed；prepared 不能证明发生切换');
  const plan = record.envelope.plan;
  uuid(terminalRollbackOperationId, 'terminalRollbackOperationId');
  if (terminalRollbackOperationId !== plan.lock.operationId) fail('ROLLBACK_COMPLETION_TERMINAL_NOT_PLAN_LOCK', '本 slice 只接受 live same-operation terminal');
  if (journal.intentSha256 !== record.intentSha256) fail('ROLLBACK_COMPLETION_INTENT_MISMATCH', 'intent SHA 与 record 不一致');
  exact(db, ['migrationId', 'operationId', 'migrationState', 'txnPhase', 'commitNonce', 'oldReceipt', 'processRows'], 'db');
  uuid(db.migrationId, 'db.migrationId'); uuid(db.operationId, 'db.operationId');
  if (db.migrationId !== record.migrationId) fail('ROLLBACK_COMPLETION_DB_MIGRATION_MISMATCH', 'DB migration 与 record 不一致');
  if (db.operationId !== terminalRollbackOperationId || db.operationId !== plan.lock.operationId) fail('ROLLBACK_COMPLETION_DB_OPERATION_MISMATCH', 'DB operation 必须等于 terminal 且等于 plan.lock.operationId');
  if (db.migrationState !== 'prepared' || db.txnPhase !== 'trial_attested' || db.commitNonce !== null) fail('ROLLBACK_COMPLETION_DB_NOT_OLD', 'DB 必须仍是 prepared/trial_attested/commitNonce=null');
  if (db.processRows !== 0) fail('ROLLBACK_COMPLETION_PROCESS_PRESENT', 'DB old 但仍有 process row');
  exact(db.oldReceipt, ['id', 'artifactSha256', 'artifactSize'], 'db.oldReceipt');
  uuid(db.oldReceipt.id, 'db.oldReceipt.id'); sha(db.oldReceipt.artifactSha256, 'db.oldReceipt.artifactSha256'); positiveInt(db.oldReceipt.artifactSize, 'db.oldReceipt.artifactSize');
  if (db.oldReceipt.id !== plan.oldReceiptId || db.oldReceipt.artifactSha256 !== plan.oldArtifactSha256 || db.oldReceipt.artifactSize !== plan.oldArtifactSize) fail('ROLLBACK_COMPLETION_OLD_DB_RECEIPT_MISMATCH', 'old DB receipt 与 record plan 不一致');
  exact(observed, ['active', 'candidate', 'retained'], 'observed');
  if (observed.retained !== null) fail('ROLLBACK_COMPLETION_RETAINED_PRESENT', 'rollback completion retained 必须 absent');
  const active = digestObj(observed.active, 'observed.active'); const candidate = digestObj(observed.candidate, 'observed.candidate');
  if (!same(active, roleDigest(record.envelope.roles.old))) fail('ROLLBACK_COMPLETION_OLD_SIDE_MISMATCH', 'active side 与 record old 不一致');
  if (!same(candidate, roleDigest(record.envelope.roles.candidate))) fail('ROLLBACK_COMPLETION_CANDIDATE_SIDE_MISMATCH', 'candidate side 与 record candidate 不一致');
  return {
    schemaVersion: 1, kind: KIND, domain: DOMAIN,
    recordSha256, intentSha256: journal.intentSha256, lastPhaseSha256: journal.lastPhaseSha256, lastPhase: journal.lastPhase,
    instanceId: plan.instanceId, migrationId: record.migrationId, nonce: plan.nonce, terminalRollbackOperationId,
    old: { generationId: plan.oldGenerationId, receiptId: plan.oldReceiptId, contentDigest: active.contentDigest, identityDigest: active.identityDigest },
    candidate: { generationId: plan.newGenerationId, receiptId: plan.newReceiptId, contentDigest: candidate.contentDigest, identityDigest: candidate.identityDigest },
    db: { migrationId: db.migrationId, operationId: db.operationId, migrationState: 'prepared', txnPhase: 'trial_attested', commitNonce: null,
      oldReceipt: { id: db.oldReceipt.id, artifactSha256: db.oldReceipt.artifactSha256, artifactSize: db.oldReceipt.artifactSize }, processRows: 0 },
    flags: { rollbackComplete: true, oldDbUnmoved: true, identityContentSidesExact: true, forwardJournalAppended: false, terminalOperationBound: true, sameOperationAsPlanLock: true },
  };
}
function validateCompletion(record) {
  exact(record, COMPLETION_KEYS, 'completion');
  if (record.schemaVersion !== 1 || record.kind !== KIND || record.domain !== DOMAIN) fail('ROLLBACK_COMPLETION_SCHEMA_INVALID', 'schema/kind/domain 非法');
  sha(record.recordSha256, 'recordSha256'); sha(record.intentSha256, 'intentSha256'); sha(record.lastPhaseSha256, 'lastPhaseSha256');
  if (!FORWARD_PHASES.has(record.lastPhase)) fail('ROLLBACK_COMPLETION_PHASE_INVALID', 'lastPhase 非法');
  uuid(record.terminalRollbackOperationId, 'terminalRollbackOperationId');
  uuid(record.instanceId, 'instanceId'); uuid(record.migrationId, 'migrationId'); uuid(record.nonce, 'nonce');
  exact(record.old, ['generationId', 'receiptId', 'contentDigest', 'identityDigest'], 'old');
  exact(record.candidate, ['generationId', 'receiptId', 'contentDigest', 'identityDigest'], 'candidate');
  uuid(record.old.generationId, 'old.generationId'); uuid(record.candidate.generationId, 'candidate.generationId');
  uuid(record.old.receiptId, 'old.receiptId'); uuid(record.candidate.receiptId, 'candidate.receiptId');
  sha(record.old.contentDigest, 'old.contentDigest'); sha(record.old.identityDigest, 'old.identityDigest');
  sha(record.candidate.contentDigest, 'candidate.contentDigest'); sha(record.candidate.identityDigest, 'candidate.identityDigest');
  exact(record.db, ['migrationId', 'operationId', 'migrationState', 'txnPhase', 'commitNonce', 'oldReceipt', 'processRows'], 'db');
  uuid(record.db.migrationId, 'db.migrationId'); uuid(record.db.operationId, 'db.operationId');
  if (record.db.migrationId !== record.migrationId || record.db.operationId !== record.terminalRollbackOperationId) fail('ROLLBACK_COMPLETION_DB_BINDING_MISMATCH', 'db migration/operation 不匹配');
  if (record.db.migrationState !== 'prepared' || record.db.txnPhase !== 'trial_attested' || record.db.commitNonce !== null || record.db.processRows !== 0) fail('ROLLBACK_COMPLETION_DB_NOT_OLD', 'db 必须 old');
  exact(record.db.oldReceipt, ['id', 'artifactSha256', 'artifactSize'], 'db.oldReceipt');
  uuid(record.db.oldReceipt.id, 'db.oldReceipt.id'); sha(record.db.oldReceipt.artifactSha256, 'db.oldReceipt.artifactSha256'); positiveInt(record.db.oldReceipt.artifactSize, 'db.oldReceipt.artifactSize');
  if (record.db.oldReceipt.id !== record.old.receiptId) fail('ROLLBACK_COMPLETION_OLD_DB_RECEIPT_MISMATCH', 'old receipt id 不匹配');
  exact(record.flags, ['rollbackComplete', 'oldDbUnmoved', 'identityContentSidesExact', 'forwardJournalAppended', 'terminalOperationBound', 'sameOperationAsPlanLock'], 'flags');
  if (record.flags.rollbackComplete !== true || record.flags.oldDbUnmoved !== true || record.flags.identityContentSidesExact !== true || record.flags.forwardJournalAppended !== false || record.flags.terminalOperationBound !== true || record.flags.sameOperationAsPlanLock !== true) fail('ROLLBACK_COMPLETION_FLAGS_INVALID', 'flags 非法');
  const { digest, ...body } = record;
  if (!SHA_RE.test(String(digest ?? '')) || digest !== digestOf(body)) fail('ROLLBACK_COMPLETION_DIGEST_MISMATCH', 'completion digest 不匹配');
  return body;
}

export function buildManagedRollbackCompletion({ recordBytes, record, recordSha256, journal, db, observed, terminalRollbackOperationId } = {}) {
  const src = resolveRecordSource({ recordBytes, record, recordSha256 });
  const body = buildBody({ record: src.record, recordSha256: src.recordSha256, journal, db, observed, terminalRollbackOperationId });
  const recordOut = { ...body, digest: digestOf(body) };
  return Object.freeze({ record: Object.freeze(recordOut), digest: recordOut.digest, noWrites: true, authorization: false, publicationAuthorized: false, startAuthorized: false, recoveryAuthorized: false });
}

export function encodeManagedRollbackCompletion(record) {
  const body = validateCompletion(record);
  const bytes = Buffer.from(`${canonicalJson({ ...body, digest: record.digest })}\n`, 'utf8');
  if (bytes.length > MAX_BYTES) fail('ROLLBACK_COMPLETION_LIMIT', 'completion 超过 64KiB');
  return Object.freeze({ bytes, digest: record.digest, noWrites: true, authorization: false, startAuthorized: false, publicationAuthorized: false, recoveryAuthorized: false });
}

export function decodeManagedRollbackCompletion(input, { maxBytes = MAX_BYTES } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_BYTES) fail('ROLLBACK_COMPLETION_LIMIT_INVALID', 'maxBytes 非法');
  const bytes = bytesOf(input); if (!bytes) fail('ROLLBACK_COMPLETION_BYTES_REQUIRED', '需要 Buffer');
  if (bytes.length <= 0 || bytes.length > maxBytes) fail('ROLLBACK_COMPLETION_LIMIT', 'completion bytes 越界');
  let parsed; try { parsed = JSON.parse(bytes.toString('utf8')); } catch { fail('ROLLBACK_COMPLETION_NONCANONICAL', 'completion 非 JSON'); }
  const body = validateCompletion(parsed);
  if (bytes.toString('utf8') !== `${canonicalJson({ ...body, digest: parsed.digest })}\n`) fail('ROLLBACK_COMPLETION_NONCANONICAL', 'completion 非 canonical');
  return Object.freeze({ record: Object.freeze(parsed), digest: parsed.digest, noWrites: true, authorization: false, publicationAuthorized: false, startAuthorized: false, recoveryAuthorized: false });
}
