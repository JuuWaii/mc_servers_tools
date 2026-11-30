// R97 cold filesystem rollback-terminal verifier. It runs after restart without
// a lease, capability mint, DB access, startup/gate wiring, or writes. It
// composes actual marker + actual binding + actual old/candidate trees + actual
// journal tail and returns only a sanitized predicate (booleans/reason code).
// DB proof is intentionally outside this module (runtime composes it separately).
import fs from 'node:fs';
import path from 'node:path';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';
import { readManagedRollbackMarker } from './generation-rollback-marker-store.js';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { collectGenerationPairBaseline } from './generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from './generation-managed-baseline-envelope.js';

const SHA_RE = /^[0-9a-f]{64}$/;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function sameDigest(a, b) { return Boolean(a && b && a.contentDigest === b.contentDigest && a.identityDigest === b.identityDigest); }
function ensureAbsent(target) {
  try { fs.lstatSync(target); fail('ROLLBACK_COLD_RETAINED_PRESENT', 'retained present'); }
  catch (e) { if (e.code === 'ENOENT') return; if (e?.code === 'ROLLBACK_COLD_RETAINED_PRESENT') throw e; fail('ROLLBACK_COLD_RETAINED_UNSAFE', 'retained unsafe'); }
}
function sanitized(reasonCode, checks) {
  const matched = Object.values(checks).every((v) => v === true);
  return Object.freeze({
    schemaVersion: 1,
    status: 'cold_rollback_terminal_predicate',
    predicate: 'rollback_terminal_matched',
    matched,
    reasonCode: matched ? null : reasonCode,
    checks: Object.freeze({ ...checks }),
    leaseRequired: false,
    noWrites: true,
    authorization: false,
    publicationAuthorized: false,
    startAuthorized: false,
    automaticRecovery: false,
  });
}

export async function verifyColdRollbackTerminal({ dataDir, instanceId, nonce } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir || dataDir.includes('\0')) fail('ROLLBACK_COLD_DATA_DIR_INVALID', 'dataDir invalid');
  const checks = { marker: false, binding: false, journalTail: false, oldTree: false, candidateTree: false, retainedAbsent: false };
  let marker; let binding; let journal; let plan; let rebuilt;
  try {
    marker = readManagedRollbackMarker({ dataDir, instanceId, nonce });
    if (marker.status !== 'rollback_marker_read') fail('ROLLBACK_COLD_MARKER_MISSING', 'marker missing');
    checks.marker = true;
  } catch (e) { return sanitized(e.code ?? 'ROLLBACK_COLD_MARKER_INVALID', checks); }
  try {
    binding = readGenerationBindingRecord({ dataDir, instanceId, nonce });
    if (binding.status !== 'binding_record_read') fail('ROLLBACK_COLD_BINDING_MISSING', 'binding missing');
    if (binding.recordSha256 !== marker.record.recordSha256) fail('ROLLBACK_COLD_BINDING_SHA_MISMATCH', 'binding sha mismatch');
    if (binding.record.intentSha256 !== marker.record.intentSha256 || binding.record.migrationId !== marker.record.migrationId) fail('ROLLBACK_COLD_BINDING_IDENTITY_MISMATCH', 'binding identity mismatch');
    plan = binding.record.envelope.plan;
    if (plan.instanceId !== instanceId || plan.nonce !== nonce) fail('ROLLBACK_COLD_BINDING_PLAN_MISMATCH', 'binding plan mismatch');
    if (plan.lock.operationId !== marker.record.terminalRollbackOperationId) fail('ROLLBACK_COLD_TERMINAL_MISMATCH', 'terminal mismatch');
    checks.binding = true;
  } catch (e) { return sanitized(e.code ?? 'ROLLBACK_COLD_BINDING_INVALID', checks); }
  try {
    journal = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce });
    if (journal.latestPhase !== marker.record.lastPhase) fail('ROLLBACK_COLD_JOURNAL_PHASE_MISMATCH', 'phase mismatch');
    const tail = journal.phases.length ? journal.phases[journal.phases.length - 1] : null;
    if (!tail || tail.sha256 !== marker.record.lastPhaseSha256) fail('ROLLBACK_COLD_JOURNAL_SHA_MISMATCH', 'tail sha mismatch');
    if (journal.intentSha256 !== marker.record.intentSha256) fail('ROLLBACK_COLD_JOURNAL_INTENT_MISMATCH', 'intent mismatch');
    for (const [k, v] of [['oldGenerationId', plan.oldGenerationId], ['newGenerationId', plan.newGenerationId], ['oldReceiptId', plan.oldReceiptId], ['newReceiptId', plan.newReceiptId]]) {
      if (journal.intent[k] !== v) fail('ROLLBACK_COLD_JOURNAL_PLAN_MISMATCH', 'journal plan mismatch');
    }
    checks.journalTail = true;
  } catch (e) { return sanitized(e.code ?? 'ROLLBACK_COLD_JOURNAL_INVALID', checks); }
  try {
    const roles = binding.record.envelope.roles;
    const oldRoot = path.join(dataDir, roles.old.relativePath);
    const candidateRoot = path.join(dataDir, roles.candidate.relativePath);
    ensureAbsent(path.join(dataDir, roles.retained.relativePath));
    const pair = await collectGenerationPairBaseline({ oldRoot, stagingRoot: candidateRoot });
    rebuilt = buildManagedBaselineEnvelope({ plan, managedRoot: dataDir, oldBaseline: pair.old, candidateBaseline: pair.staging });
    if (!sameDigest(marker.record.old, rebuilt.roles.old) || marker.record.old.generationId !== plan.oldGenerationId || marker.record.old.receiptId !== plan.oldReceiptId) fail('ROLLBACK_COLD_OLD_TREE_MISMATCH', 'old tree mismatch');
    checks.oldTree = true;
    if (!sameDigest(marker.record.candidate, rebuilt.roles.candidate) || marker.record.candidate.generationId !== plan.newGenerationId || marker.record.candidate.receiptId !== plan.newReceiptId) fail('ROLLBACK_COLD_CANDIDATE_TREE_MISMATCH', 'candidate tree mismatch');
    checks.candidateTree = true;
    if (rebuilt.payloadDigest !== binding.record.envelope.payloadDigest) fail('ROLLBACK_COLD_REBUILT_DIGEST_MISMATCH', 'rebuilt digest mismatch');
    ensureAbsent(path.join(dataDir, roles.retained.relativePath));
    const tailAgain=await readGenerationPhases({journalParent:path.join(dataDir,'generation-journal'),instanceId,nonce});
    if(tailAgain.latestPhase!==journal.latestPhase||tailAgain.intentSha256!==journal.intentSha256||tailAgain.phases.at(-1)?.sha256!==marker.record.lastPhaseSha256) {
      fail('ROLLBACK_COLD_JOURNAL_CHANGED','phase changed during filesystem observation');
    }
    if(readManagedRollbackMarker({dataDir,instanceId,nonce}).markerSha256!==marker.markerSha256||readGenerationBindingRecord({dataDir,instanceId,nonce}).recordSha256!==binding.recordSha256) {
      fail('ROLLBACK_COLD_RECORD_CHANGED','record changed during filesystem observation');
    }
    checks.retainedAbsent = true;
  } catch (e) { return sanitized(e.code ?? 'ROLLBACK_COLD_TREE_INVALID', checks); }
  return sanitized(null, checks);
}
