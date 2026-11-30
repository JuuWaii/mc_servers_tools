// R96 private rollback-marker verifier. It observes (never writes) the actual
// rollback marker, actual previous binding, journal tail, and restored old/
// candidate roots under one exact lease. A successful verification mints an
// in-process nominal capability via WeakMap; serialized/forged objects fail.
// No DB writes, no startup/gate wiring, no authorization.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';
import { readManagedRollbackMarker } from './generation-rollback-marker-store.js';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { collectGenerationPairBaseline } from './generation-tree-baseline.js';
import { buildManagedBaselineEnvelope } from './generation-managed-baseline-envelope.js';

const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const CAPABILITIES = new WeakMap();
const PRIVATE_LEASE = new WeakMap();
const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PHASE_ORDER = ['prepared', 'old_moved', 'new_installed', 'db_committed', 'cleanup_done'];
const MAX_JOURNAL_BYTES = 4096;

function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
function deepFreeze(v) {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) deepFreeze(v[k]);
    if (!Object.isFrozen(v)) Object.freeze(v);
  }
  return v;
}
function validateLock(lock) {
  if (!lock || typeof lock !== 'object' || typeof lock.operationId !== 'string' || !lock.operationId || !LOCK_PURPOSES.has(lock.purpose)) {
    fail('ROLLBACK_VERIFY_LOCK_FACTS_INVALID', '需要 lock:{operationId,purpose}');
  }
  return lock;
}
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('ROLLBACK_VERIFY_LOCK_REQUIRED', '需要活 lease/assertOwned + lockToken');
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('ROLLBACK_VERIFY_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) {
    fail('ROLLBACK_VERIFY_LOCK_BINDING_MISMATCH', `${phase} lease operation/purpose 与 caller lock 不一致`);
  }
}
function sameDigest(a, b) { return Boolean(a && b && a.contentDigest === b.contentDigest && a.identityDigest === b.identityDigest); }
function ensureAbsent(target, label) {
  try { fs.lstatSync(target); fail('ROLLBACK_VERIFY_RETAINED_PRESENT', `${label} 必须 absent`); }
  catch (e) { if (e.code === 'ENOENT') return; if (e?.code === 'ROLLBACK_VERIFY_RETAINED_PRESENT') throw e; fail('ROLLBACK_VERIFY_RETAINED_UNSAFE', `${label} 状态不可证`); }
}
function readRegularCanonical(file, label) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_MISSING', `${label} 缺失`); fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_UNSAFE', `${label} 不可读`); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o777) !== 0o444 || st.size <= 0 || st.size > MAX_JOURNAL_BYTES) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_UNSAFE', `${label} 必须单 link 0444 bounded regular`);
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== st.dev || pre.ino !== st.ino || pre.size !== st.size) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_UNSAFE', `${label} 身份不一致`);
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_UNSAFE', `${label} EOF`); pos += n; }
    const post = fs.fstatSync(fd); if (post.size !== pre.size || post.mtimeMs !== pre.mtimeMs || post.ctimeMs !== pre.ctimeMs) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_UNSAFE', `${label} 读取期间变化`);
    return buf.toString('utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}
function readJournalTailSync(dataDir, instanceId, nonce) {
  const dir = path.join(dataDir, 'generation-journal', instanceId);
  const intentText = readRegularCanonical(path.join(dir, `${nonce}.json`), 'journal intent');
  let intent; try { intent = JSON.parse(intentText); } catch { fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_NONCANONICAL', 'intent JSON 非法'); }
  const intentKeys = ['schemaVersion', 'instanceId', 'nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId', 'phase'];
  if (JSON.stringify(Object.keys(intent).sort()) !== JSON.stringify([...intentKeys].sort()) || intent.schemaVersion !== 1 || intent.phase !== 'prepared'
    || intent.instanceId !== instanceId || intent.nonce !== nonce || !UUID_RE.test(intent.instanceId) || !UUID_RE.test(intent.nonce)
    || !UUID_RE.test(intent.oldGenerationId) || !UUID_RE.test(intent.newGenerationId)
    || typeof intent.oldReceiptId !== 'string' || typeof intent.newReceiptId !== 'string') fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_NONCANONICAL', 'intent fields 非法');
  if (intentText !== `${JSON.stringify(intent)}\n`) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_NONCANONICAL', 'intent bytes 非 canonical');
  const intentSha256 = sha(intentText);
  let names; try { names = fs.readdirSync(dir); } catch { fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_UNSAFE', 'journal dir 不可读'); }
  const phases = [];
  for (const name of names) {
    if (name === `${nonce}.json` || name === `${nonce}.pre-first-write.json`) continue;
    const m = new RegExp(`^${nonce}\\.phase-(\\d+)\\.json$`).exec(name);
    if (!m) continue;
    const seq = Number(m[1]);
    const text = readRegularCanonical(path.join(dir, name), `journal phase-${seq}`);
    let r; try { r = JSON.parse(text); } catch { fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_NONCANONICAL', 'phase JSON 非法'); }
    const keys = ['schemaVersion', 'instanceId', 'nonce', 'seq', 'previousSha256', 'phase'];
    if (JSON.stringify(Object.keys(r).sort()) !== JSON.stringify([...keys].sort()) || r.schemaVersion !== 1 || r.instanceId !== instanceId || r.nonce !== nonce
      || r.seq !== seq || !PHASE_ORDER.includes(r.phase) || r.phase === 'prepared' || !SHA_RE.test(r.previousSha256)) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_NONCANONICAL', 'phase fields 非法');
    if (text !== `${JSON.stringify(r)}\n`) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_NONCANONICAL', 'phase bytes 非 canonical');
    phases.push({ ...r, sha256: sha(text) });
  }
  phases.sort((a, b) => a.seq - b.seq);
  let previous = intentSha256;
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i];
    if (p.seq !== i + 1 || p.phase !== PHASE_ORDER[i + 1] || p.previousSha256 !== previous) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_CHAIN', 'journal phase 序列/链非法');
    previous = p.sha256;
  }
  if (!phases.length) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_EMPTY', 'journal 无 tail phase');
  const last = phases[phases.length - 1];
  return { intent, intentSha256, latestPhase: last.phase, tailSha256: last.sha256 };
}
function canonicalFacts(facts) {
  return deepFreeze({
    leaseBound: true,
    status: facts.status, dataDir: facts.dataDir, instanceId: facts.instanceId, nonce: facts.nonce,
    migrationId: facts.migrationId, recordSha256: facts.recordSha256,
    markerSha256: facts.markerSha256, bindingSha256: facts.bindingSha256, journalLastPhaseSha256: facts.journalLastPhaseSha256,
    terminalRollbackOperationId: facts.terminalRollbackOperationId, lockPurpose: facts.lockPurpose,
    old: Object.freeze({ ...facts.old }), candidate: Object.freeze({ ...facts.candidate }),
    markerRecord: deepFreeze(facts.markerRecord), bindingRecord: deepFreeze(facts.bindingRecord),
  });
}
function mintCapability(facts, lease) {
  const capability = Object.freeze({});
  CAPABILITIES.set(capability, canonicalFacts(facts));
  PRIVATE_LEASE.set(capability, Object.freeze({ locks: lease.locks, lockToken: lease.lockToken, trees: lease.trees }));
  return capability;
}

export async function verifyManagedRollbackMarker({ dataDir, instanceId, nonce, locks, lockToken, lock } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir || dataDir.includes('\0')) {
    fail('ROLLBACK_VERIFY_DATA_DIR_INVALID', 'dataDir 必须 canonical 绝对路径');
  }
  const lockFacts = validateLock(lock);
  const marker = readManagedRollbackMarker({ dataDir, instanceId, nonce });
  if (marker.status !== 'rollback_marker_read') fail('ROLLBACK_VERIFY_MARKER_MISSING', 'rollback marker 不可读/缺失');
  const record = marker.record;
  if (record.terminalRollbackOperationId !== lockFacts.operationId) fail('ROLLBACK_VERIFY_TERMINAL_OPERATION_MISMATCH', 'lock.operationId 与 marker terminal 不一致');
  assertLease(locks, instanceId, lockToken, lockFacts, 'before');

  if (marker.record.instanceId !== instanceId || marker.record.nonce !== nonce) fail('ROLLBACK_VERIFY_MARKER_PAIR_MISMATCH', 'marker path/instance/nonce 不一致');
  const binding = readGenerationBindingRecord({ dataDir, instanceId, nonce });
  if (binding.status !== 'binding_record_read') fail('ROLLBACK_VERIFY_BINDING_MISSING', 'actual previous binding 缺失/不可读');
  if (binding.recordSha256 !== marker.record.recordSha256) fail('ROLLBACK_VERIFY_BINDING_SHA_MISMATCH', 'actual previous binding sha 与 marker 不一致');
  if (binding.record.intentSha256 !== marker.record.intentSha256 || binding.record.migrationId !== marker.record.migrationId) {
    fail('ROLLBACK_VERIFY_BINDING_BINDING_MISMATCH', 'actual binding intent/migration 与 marker 不一致');
  }
  const plan = binding.record.envelope.plan;
  if (plan.instanceId !== instanceId || plan.nonce !== nonce) fail('ROLLBACK_VERIFY_BINDING_PLAN_MISMATCH', 'binding plan instance/nonce 不一致');
  if (plan.lock.operationId !== marker.record.terminalRollbackOperationId) fail('ROLLBACK_VERIFY_TERMINAL_PLAN_LOCK_MISMATCH', 'terminal 与 binding plan.lock.operationId 不一致');
  if (plan.lock.purpose !== lockFacts.purpose) fail('ROLLBACK_VERIFY_PURPOSE_MISMATCH', 'lock.purpose 与 binding plan.lock.purpose 不一致');

  let journal;
  try { journal = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce }); }
  catch (e) { fail('ROLLBACK_VERIFY_JOURNAL_UNREADABLE', `journal 不可读：${e.code ?? e.message}`); }
  if (journal.latestPhase !== marker.record.lastPhase) fail('ROLLBACK_VERIFY_LAST_PHASE_MISMATCH', 'journal latestPhase 与 marker lastPhase 不一致');
  const lastPhase = journal.phases.length ? journal.phases[journal.phases.length - 1] : null;
  if (!lastPhase) fail('ROLLBACK_VERIFY_JOURNAL_EMPTY', 'journal 无 tail phase');
  const journalTailSha = lastPhase.sha256;
  if (journalTailSha !== marker.record.lastPhaseSha256) fail('ROLLBACK_VERIFY_LAST_PHASE_SHA_MISMATCH', 'journal tail sha 与 marker lastPhaseSha256 不一致');
  if (journal.intentSha256 !== marker.record.intentSha256) fail('ROLLBACK_VERIFY_INTENT_SHA_MISMATCH', 'journal intent sha 与 marker 不一致');
  if (journal.intent.instanceId !== instanceId || journal.intent.nonce !== nonce) fail('ROLLBACK_VERIFY_JOURNAL_PAIR_MISMATCH', 'journal intent instance/nonce 不一致');
  const journalPlanChecks = [
    ['oldGenerationId', plan.oldGenerationId], ['newGenerationId', plan.newGenerationId],
    ['oldReceiptId', plan.oldReceiptId], ['newReceiptId', plan.newReceiptId],
  ];
  for (const [k, v] of journalPlanChecks) if (journal.intent[k] !== v) fail('ROLLBACK_VERIFY_JOURNAL_PLAN_MISMATCH', `journal ${k} 与 plan 不一致`);

  const roles = binding.record.envelope.roles;
  const oldRoot = path.join(dataDir, roles.old.relativePath);
  const candidateRoot = path.join(dataDir, roles.candidate.relativePath);
  const retainedRoot = path.join(dataDir, roles.retained.relativePath);
  ensureAbsent(retainedRoot, 'retained root');
  const pair = await collectGenerationPairBaseline({ oldRoot, stagingRoot: candidateRoot });
  const rebuilt = buildManagedBaselineEnvelope({ plan, managedRoot: dataDir, oldBaseline: pair.old, candidateBaseline: pair.staging });
  if (!sameDigest(marker.record.old, rebuilt.roles.old) || marker.record.old.generationId !== plan.oldGenerationId || marker.record.old.receiptId !== plan.oldReceiptId) {
    fail('ROLLBACK_VERIFY_OLD_TREE_MISMATCH', 'old tree content/identity 与 marker 不一致');
  }
  if (!sameDigest(marker.record.candidate, rebuilt.roles.candidate) || marker.record.candidate.generationId !== plan.newGenerationId || marker.record.candidate.receiptId !== plan.newReceiptId) {
    fail('ROLLBACK_VERIFY_CANDIDATE_TREE_MISMATCH', 'candidate tree content/identity 与 marker 不一致');
  }
  if (rebuilt.payloadDigest !== binding.record.envelope.payloadDigest) fail('ROLLBACK_VERIFY_REBUILT_DIGEST_MISMATCH', 'actual tree rebuilt envelope digest 与 actual prior binding 不一致');
  ensureAbsent(retainedRoot, 'retained root after scans');
  const journalAfter = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce });
  const lastPhaseAfter = journalAfter.phases.length ? journalAfter.phases[journalAfter.phases.length - 1] : null;
  if (!lastPhaseAfter || journalAfter.latestPhase !== journal.latestPhase || journalAfter.intentSha256 !== journal.intentSha256 || lastPhaseAfter.sha256 !== journalTailSha) {
    fail('ROLLBACK_VERIFY_JOURNAL_CHANGED', 'journal tail 在 scans 后变化');
  }
  for (const [k, v] of journalPlanChecks) if (journalAfter.intent[k] !== v) fail('ROLLBACK_VERIFY_JOURNAL_PLAN_MISMATCH', `journal after ${k} 与 plan 不一致`);
  assertLease(locks, instanceId, lockToken, lockFacts, 'after');

  const markerAfter = readManagedRollbackMarker({ dataDir, instanceId, nonce });
  if (markerAfter.status !== 'rollback_marker_read' || markerAfter.markerSha256 !== marker.markerSha256) fail('ROLLBACK_VERIFY_MARKER_CHANGED', 'marker 在验证期间变化');
  const bindingAfter = readGenerationBindingRecord({ dataDir, instanceId, nonce });
  if (bindingAfter.status !== 'binding_record_read' || bindingAfter.recordSha256 !== binding.recordSha256) fail('ROLLBACK_VERIFY_BINDING_CHANGED', 'binding 在验证期间变化');
  const facts = {
    status: 'rollback_marker_verified', dataDir, instanceId, nonce,
    markerSha256: marker.markerSha256, bindingSha256: binding.recordSha256,
    journalLastPhaseSha256: journalTailSha, terminalRollbackOperationId: marker.record.terminalRollbackOperationId,
    lockPurpose: lockFacts.purpose,
    migrationId: marker.record.migrationId,
    recordSha256: marker.record.recordSha256,
    old: {
      generationId: marker.record.old.generationId, receiptId: marker.record.old.receiptId,
      contentDigest: marker.record.old.contentDigest, identityDigest: marker.record.old.identityDigest,
    },
    candidate: {
      generationId: marker.record.candidate.generationId, receiptId: marker.record.candidate.receiptId,
      contentDigest: marker.record.candidate.contentDigest, identityDigest: marker.record.candidate.identityDigest,
    },
    markerRecord: marker.record,
    bindingRecord: binding.record,
  };
  const trees=[pair.old,pair.staging].map(tree=>({tree,rootAtMint:fs.lstatSync(tree.rootRealpath)}));
  const capability = mintCapability(facts, { locks, lockToken, trees });
  const publicFacts = CAPABILITIES.get(capability);
  return deepFreeze({
    schemaVersion: 1, ...publicFacts, capability, proof: capability,
    snapshotOnly: true, noWrites: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
  });
}

export function assertVerifiedManagedRollbackMarker(proof) {
  const facts = CAPABILITIES.get(proof);
  if (!facts) fail('ROLLBACK_VERIFY_PROOF_INVALID', 'proof 不是本模块 minted 的 verified marker capability');
  return deepFreeze({
    schemaVersion: 1,
    status: 'rollback_marker_verified',
    verified: true,
    nominalProof: true,
    dataDir: facts.dataDir,
    instanceId: facts.instanceId,
    nonce: facts.nonce,
    migrationId: facts.migrationId,
    terminalRollbackOperationId: facts.terminalRollbackOperationId,
    lockPurpose: facts.lockPurpose,
    markerSha256: facts.markerSha256,
    bindingSha256: facts.bindingSha256,
    recordSha256: facts.recordSha256,
    journalLastPhaseSha256: facts.journalLastPhaseSha256,
    old: facts.old,
    candidate: facts.candidate,
    markerRecord: facts.markerRecord,
    bindingRecord: facts.bindingRecord,
    snapshotOnly: true,
    noWrites: true,
    authorization: false,
    publicationAuthorized: false,
    startAuthorized: false,
    automaticRecovery: false,
  });
}

export function revalidateManagedRollbackMarkerCapability(capability, expected = null, lease = null) {
  const facts = CAPABILITIES.get(capability);
  if (!facts) fail('ROLLBACK_VERIFY_CAPABILITY_INVALID', 'capability 不是本模块 minted 对象');
  const privateLease = PRIVATE_LEASE.get(capability);
  if (!privateLease) fail('ROLLBACK_VERIFY_LEASE_UNBOUND', 'capability 未绑定 live lease');
  if (lease !== null && (lease.locks !== privateLease.locks || lease.lockToken !== privateLease.lockToken)) {
    fail('ROLLBACK_VERIFY_LEASE_INSTANCE_MISMATCH', '必须使用签发 proof 时的同一租约');
  }
  const lockFacts = { operationId: facts.terminalRollbackOperationId, purpose: facts.lockPurpose };
  assertLease(privateLease.locks, facts.instanceId, privateLease.lockToken, lockFacts, 'revalidate-before');

  const marker = readManagedRollbackMarker({ dataDir: facts.dataDir, instanceId: facts.instanceId, nonce: facts.nonce });
  if (marker.status !== 'rollback_marker_read' || marker.markerSha256 !== facts.markerSha256) fail('ROLLBACK_VERIFY_REVALIDATE_MARKER_CHANGED', 'actual marker changed since verify');
  const binding = readGenerationBindingRecord({ dataDir: facts.dataDir, instanceId: facts.instanceId, nonce: facts.nonce });
  if (binding.status !== 'binding_record_read' || binding.recordSha256 !== facts.bindingSha256 || binding.recordSha256 !== marker.record.recordSha256) {
    fail('ROLLBACK_VERIFY_REVALIDATE_BINDING_CHANGED', 'actual binding changed since verify');
  }
  const journal = readJournalTailSync(facts.dataDir, facts.instanceId, facts.nonce);
  if (journal.latestPhase !== facts.markerRecord.lastPhase || journal.tailSha256 !== facts.journalLastPhaseSha256
    || journal.intentSha256 !== facts.markerRecord.intentSha256) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_CHANGED', 'actual journal tail changed since verify');
  const plan = facts.bindingRecord.envelope.plan;
  for (const [k, v] of [['oldGenerationId', plan.oldGenerationId], ['newGenerationId', plan.newGenerationId], ['oldReceiptId', plan.oldReceiptId], ['newReceiptId', plan.newReceiptId]]) {
    if (journal.intent[k] !== v) fail('ROLLBACK_VERIFY_REVALIDATE_JOURNAL_PLAN_MISMATCH', `journal ${k} 与 plan 不一致`);
  }
  const retainedRoot = path.join(facts.dataDir, facts.bindingRecord.envelope.roles.retained.relativePath);
  ensureAbsent(retainedRoot, 'retained root revalidate');
  // The full bytes were hashed during async minting. A bounded metadata
  // walk inside the SQLite transaction detects ordinary changes since then.
  // This is not fd-relative containment against another same-UID writer.
  for(const {tree,rootAtMint} of privateLease.trees){
    const check=(file,expected)=>{
      const st=fs.lstatSync(file);
      if(st.isSymbolicLink()||!['dev','ino','mode','nlink','size','mtimeMs','ctimeMs'].every(k=>st[k]===expected[k])){
        fail('ROLLBACK_VERIFY_TREE_METADATA_CHANGED','restored tree changed after verification');
      }
    };
    if(fs.realpathSync(tree.rootRealpath)!==tree.rootRealpath)fail('ROLLBACK_VERIFY_TREE_METADATA_CHANGED','tree root changed');
    check(tree.rootRealpath,rootAtMint);
    for(const e of tree.entries)check(path.join(tree.rootRealpath,e.rel),e);
    check(tree.rootRealpath,rootAtMint);
  }
  assertLease(privateLease.locks, facts.instanceId, privateLease.lockToken, lockFacts, 'revalidate-after');

  if (expected !== null) {
    if (!expected || typeof expected !== 'object' || Array.isArray(expected)) fail('ROLLBACK_VERIFY_EXPECTED_INVALID', 'expected 必须 object');
    for (const [k, v] of Object.entries(expected)) {
      if (!(k in facts)) fail('ROLLBACK_VERIFY_EXPECTED_UNKNOWN', `expected 字段 ${k} 不在 capability facts`);
      if (JSON.stringify(facts[k]) !== JSON.stringify(v)) fail('ROLLBACK_VERIFY_EXPECTED_MISMATCH', `capability ${k} 与 expected 不一致`);
    }
  }
  return deepFreeze({
    schemaVersion: 1, status: 'rollback_marker_capability_revalidated', facts,
    actual: { markerSha256: marker.markerSha256, bindingSha256: binding.recordSha256, journalTailSha256: journal.tailSha256, retainedAbsent: true },
    revalidated: true, leaseBound: true, leaseLive: true, snapshotOnly: true, noWrites: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
  });
}
