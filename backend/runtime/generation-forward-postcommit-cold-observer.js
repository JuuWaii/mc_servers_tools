// R101 strict cold forward files+binding observer for postcommit db_committed.
// No lease/mint/DB/JVM/startup. It verifies actual binding, actual journal
// phase chain, and actual installed files. cleanup_done is never accepted here:
// its old-retained baseline may be gone. Optional phase=new_installed is only a
// separately labelled pre-postcommit observation. Never authorizing.
import fs from 'node:fs';
import path from 'node:path';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { collectGenerationTreeBaseline, recheckGenerationTreeBaseline } from './generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from './generation-managed-baseline-envelope.js';

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function sameDigest(a, b) { return Boolean(a && b && a.contentDigest === b.contentDigest && a.identityDigest === b.identityDigest); }
function ensureAbsent(target) {
  try { fs.lstatSync(target); fail('FORWARD_POSTCOMMIT_STAGING_PRESENT', 'staging present'); }
  catch (e) { if (e.code === 'ENOENT') return; if (e?.code === 'FORWARD_POSTCOMMIT_STAGING_PRESENT') throw e; fail('FORWARD_POSTCOMMIT_STAGING_UNSAFE', 'staging unsafe'); }
}
function syntheticRoot(baseline, expectedRoot) { return { ...baseline, rootRealpath: expectedRoot }; }
function sanitized(reasonCode, checks, extra = {}) {
  const matched = Object.values(checks).every((v) => v === true);
  return Object.freeze({
    schemaVersion: 1,
    status: 'cold_forward_postcommit_predicate',
    predicate: 'forward_postcommit_files_matched',
    matched,
    phase: extra.phase ?? null,
    label: extra.label ?? null,
    postcommit: extra.postcommit ?? false,
    reasonCode: matched ? null : reasonCode,
    checks: Object.freeze({ ...checks }),
    ...extra,
    leaseRequired: false,
    noWrites: true,
    noDbWrites: true,
    noJvmStart: true,
    authorization: false,
    publicationAuthorized: false,
    startAuthorized: false,
    automaticRecovery: false,
  });
}
function phaseSpec(phase) {
  if (phase === 'db_committed') return { chain: ['old_moved', 'new_installed', 'db_committed'], label: 'db_committed', postcommit: true };
  if (phase === 'new_installed') return { chain: ['old_moved', 'new_installed'], label: 'new_installed', postcommit: false };
  fail('FORWARD_POSTCOMMIT_PHASE_ARG_INVALID', 'phase 仅 db_committed/new_installed');
}

export async function observeColdForwardPostcommit({ dataDir, instanceId, nonce, phase = 'db_committed', expectedPhaseTailSha256 = null } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir || dataDir.includes('\0')) fail('FORWARD_POSTCOMMIT_DATA_DIR_INVALID', 'dataDir invalid');
  if (expectedPhaseTailSha256 !== null && !/^[0-9a-f]{64}$/.test(expectedPhaseTailSha256)) fail('FORWARD_POSTCOMMIT_PHASE_TAIL_INVALID', 'tail sha invalid');
  const spec = phaseSpec(phase);
  const checks = { binding: false, journalChain: false, active: false, retained: false, stagingAbsent: false, oldRetainedPresent: false };
  let binding; let plan; let journal; let active; let retained; let rebuilt;
  try {
    binding = readGenerationBindingRecord({ dataDir, instanceId, nonce });
    if (binding.status !== 'binding_record_read') fail('FORWARD_POSTCOMMIT_BINDING_MISSING', 'binding missing');
    plan = binding.record.envelope.plan;
    if (plan.instanceId !== instanceId || plan.nonce !== nonce) fail('FORWARD_POSTCOMMIT_BINDING_PLAN_MISMATCH', 'binding plan path mismatch');
    checks.binding = true;
  } catch (e) { return sanitized(e.code ?? 'FORWARD_POSTCOMMIT_BINDING_INVALID', checks, { phase: spec.label, label: spec.label, postcommit: spec.postcommit }); }
  try {
    journal = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce });
    if (journal.latestPhase === 'cleanup_done') fail('FORWARD_POSTCOMMIT_CLEANUP_DONE_BASELINE_MISSING', 'cleanup_done never has postcommit retained baseline');
    if (journal.latestPhase !== spec.label) fail('FORWARD_POSTCOMMIT_PHASE_MISMATCH', `latestPhase 必须 ${spec.label}`);
    const phases = journal.phases.map((p) => p.phase);
    if (JSON.stringify(phases) !== JSON.stringify(spec.chain)) fail('FORWARD_POSTCOMMIT_PHASE_CHAIN_INVALID', 'phase chain mismatch');
    const tail = journal.phases[journal.phases.length - 1];
    if (expectedPhaseTailSha256 !== null && tail.sha256 !== expectedPhaseTailSha256) fail('FORWARD_POSTCOMMIT_PHASE_TAIL_MISMATCH', 'tail sha mismatch');
    if (journal.intentSha256 !== binding.record.intentSha256) fail('FORWARD_POSTCOMMIT_INTENT_MISMATCH', 'intent sha mismatch');
    for (const [k, v] of [['oldGenerationId', plan.oldGenerationId], ['newGenerationId', plan.newGenerationId], ['oldReceiptId', plan.oldReceiptId], ['newReceiptId', plan.newReceiptId]]) {
      if (journal.intent[k] !== v) fail('FORWARD_POSTCOMMIT_JOURNAL_PLAN_MISMATCH', `journal ${k} mismatch`);
    }
    checks.journalChain = true;
  } catch (e) { return sanitized(e.code ?? 'FORWARD_POSTCOMMIT_JOURNAL_INVALID', checks, { phase: spec.label, label: spec.label, postcommit: spec.postcommit }); }
  try {
    const roles = binding.record.envelope.roles;
    const activeRoot = path.join(dataDir, roles.old.relativePath);
    const retainedRoot = path.join(dataDir, roles.retained.relativePath);
    const stagingRoot = path.join(dataDir, roles.candidate.relativePath);
    ensureAbsent(stagingRoot);
    checks.stagingAbsent = true;
    active = await collectGenerationTreeBaseline({ root: activeRoot, label: 'active' });
    try { retained = await collectGenerationTreeBaseline({ root: retainedRoot, label: 'retained' }); }
    catch (e) { if (e.code === 'BASELINE_ROOT_MISSING') fail('FORWARD_POSTCOMMIT_OLD_RETAINED_MISSING', 'old retained baseline missing'); throw e; }
    checks.oldRetainedPresent = true;
    rebuilt = buildManagedBaselineEnvelope({ plan, managedRoot: dataDir, oldBaseline: syntheticRoot(retained, activeRoot), candidateBaseline: syntheticRoot(active, stagingRoot) });
    if (!sameDigest(binding.record.envelope.roles.old, rebuilt.roles.old)) fail('FORWARD_POSTCOMMIT_RETAINED_TREE_MISMATCH', 'retained mismatch');
    checks.retained = true;
    if (!sameDigest(binding.record.envelope.roles.candidate, rebuilt.roles.candidate)) fail('FORWARD_POSTCOMMIT_ACTIVE_TREE_MISMATCH', 'active mismatch');
    checks.active = true;
    if (rebuilt.payloadDigest !== binding.record.envelope.payloadDigest) fail('FORWARD_POSTCOMMIT_REBUILT_DIGEST_MISMATCH', 'rebuilt digest mismatch');
    await recheckGenerationTreeBaseline({root:activeRoot,baseline:active});
    await recheckGenerationTreeBaseline({root:retainedRoot,baseline:retained});
    ensureAbsent(stagingRoot);
    const bindingAfter = readGenerationBindingRecord({ dataDir, instanceId, nonce });
    if (bindingAfter.status !== 'binding_record_read' || bindingAfter.recordSha256 !== binding.recordSha256) fail('FORWARD_POSTCOMMIT_BINDING_CHANGED', 'binding changed');
    const journalAfter = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce });
    const tailAfter = journalAfter.phases.length ? journalAfter.phases[journalAfter.phases.length - 1].sha256 : null;
    if (journalAfter.latestPhase !== spec.label || tailAfter !== journal.phases[journal.phases.length - 1].sha256) fail('FORWARD_POSTCOMMIT_JOURNAL_CHANGED', 'journal changed');
  } catch (e) { return sanitized(e.code ?? 'FORWARD_POSTCOMMIT_FILES_INVALID', checks, { phase: spec.label, label: spec.label, postcommit: spec.postcommit }); }
  return sanitized(null, checks, {
    phase: spec.label, label: spec.label, postcommit: spec.postcommit,
    migrationId: binding.record.migrationId,
    bindingSha256: binding.recordSha256, intentSha256: binding.record.intentSha256,
    phaseTailSha256: journal.phases[journal.phases.length - 1].sha256,
    active: { contentDigest: rebuilt.roles.candidate.contentDigest, identityDigest: rebuilt.roles.candidate.identityDigest },
    retained: { contentDigest: rebuilt.roles.old.contentDigest, identityDigest: rebuilt.roles.old.identityDigest },
    stagingAbsent: true, oldRetainedPresent: true,
  });
}
