// R98 private READ-ONLY observer for the live forward phase new_installed.
// It checks actual binding, actual journal tail, and actual installed files:
// active == binding.candidate, retained == binding.old, staging absent. It
// performs no rename/DB/startup/JVM operation and never authorizes publication.
// A nominal in-process capability is optional; serialized/forged proofs fail.
import fs from 'node:fs';
import path from 'node:path';
import { readGenerationBindingRecord } from './generation-binding-record-store.js';
import { readGenerationPhases } from './new-instance-generation-journal.js';
import { collectGenerationTreeBaseline, recheckGenerationTreeBaseline } from './generation-tree-baseline.js';
import { createHash } from 'node:crypto';
import { buildManagedBaselineEnvelope } from './generation-managed-baseline-envelope.js';

const LOCK_PURPOSES = new Set(['core-write', 'migration']);
const CAPABILITIES = new WeakMap();
const PRIVATE_LEASES = new WeakMap();
const SHA_RE = /^[0-9a-f]{64}$/;
const PHASE_ORDER = ['prepared', 'old_moved', 'new_installed', 'db_committed', 'cleanup_done'];
const MAX_JOURNAL_BYTES = 4096;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function deepFreeze(v) { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deepFreeze(v[k]); if (!Object.isFrozen(v)) Object.freeze(v); } return v; }
function sameDigest(a, b) { return Boolean(a && b && a.contentDigest === b.contentDigest && a.identityDigest === b.identityDigest); }
function identityEntries(tree) {
  return tree.entries.map((e) => ({
    rel: e.rel, type: e.type, dev: e.dev, ino: e.ino, mode: e.mode, nlink: e.nlink,
    size: e.size, mtimeMs: e.mtimeMs, ctimeMs: e.ctimeMs,
  }));
}
function validateLock(lock) {
  if (!lock || typeof lock !== 'object' || typeof lock.operationId !== 'string' || !lock.operationId || !LOCK_PURPOSES.has(lock.purpose)) {
    fail('FORWARD_INSTALLED_LOCK_FACTS_INVALID', '需要 lock:{operationId,purpose}');
  }
  return lock;
}
function assertLease(locks, instanceId, token, lock, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('FORWARD_INSTALLED_LOCK_REQUIRED', '需要活 lease/assertOwned + lockToken');
  let details;
  try { details = locks.assertOwned(instanceId, token, { purpose: lock.purpose }); }
  catch { fail('FORWARD_INSTALLED_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== lock.purpose || details.holderOperationId !== lock.operationId) fail('FORWARD_INSTALLED_LOCK_BINDING_MISMATCH', `${phase} lease operation/purpose 不一致`);
}
function ensureAbsent(target) {
  try { fs.lstatSync(target); fail('FORWARD_INSTALLED_STAGING_PRESENT', 'staging/candidate 必须 absent'); }
  catch (e) { if (e.code === 'ENOENT') return; if (e?.code === 'FORWARD_INSTALLED_STAGING_PRESENT') throw e; fail('FORWARD_INSTALLED_STAGING_UNSAFE', 'staging 状态不可证'); }
}
function syntheticRoot(baseline, expectedRoot) { return { ...baseline, rootRealpath: expectedRoot }; }
function mint(facts, lease) {
  const capability = Object.freeze({});
  CAPABILITIES.set(capability, deepFreeze({ ...facts }));
  PRIVATE_LEASES.set(capability, Object.freeze({ locks: lease.locks, lockToken: lease.lockToken }));
  return capability;
}

function readRegularSync(file, label) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_MISSING', `${label} missing`); fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_UNSAFE', `${label} unreadable`); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o777) !== 0o444 || st.size <= 0 || st.size > MAX_JOURNAL_BYTES) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_UNSAFE', `${label} unsafe`);
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== st.dev || pre.ino !== st.ino || pre.size !== st.size) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_UNSAFE', `${label} identity`);
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_UNSAFE', `${label} eof`); pos += n; }
    return buf.toString('utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}
function readJournalSync(dataDir, instanceId, nonce) {
  const dir = path.join(dataDir, 'generation-journal', instanceId);
  const intentText = readRegularSync(path.join(dir, `${nonce}.json`), 'intent');
  let intent; try { intent = JSON.parse(intentText); } catch { fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_NONCANONICAL', 'intent json'); }
  const keys = ['schemaVersion', 'instanceId', 'nonce', 'oldGenerationId', 'newGenerationId', 'oldReceiptId', 'newReceiptId', 'phase'];
  if (JSON.stringify(Object.keys(intent).sort()) !== JSON.stringify([...keys].sort()) || intent.schemaVersion !== 1 || intent.phase !== 'prepared' || intent.instanceId !== instanceId || intent.nonce !== nonce || intentText !== `${JSON.stringify(intent)}\n`) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_NONCANONICAL', 'intent fields');
  const names = fs.readdirSync(dir);
  const phases = [];
  for (const name of names) {
    if (name === `${nonce}.json` || name === `${nonce}.pre-first-write.json`) continue;
    const m = new RegExp(`^${nonce}\\.phase-(\\d+)\\.json$`).exec(name);
    if (!m) continue;
    const seq = Number(m[1]);
    const text = readRegularSync(path.join(dir, name), `phase-${seq}`);
    let r; try { r = JSON.parse(text); } catch { fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_NONCANONICAL', 'phase json'); }
    const pkeys = ['schemaVersion', 'instanceId', 'nonce', 'seq', 'previousSha256', 'phase'];
    if (JSON.stringify(Object.keys(r).sort()) !== JSON.stringify([...pkeys].sort()) || r.schemaVersion !== 1 || r.instanceId !== instanceId || r.nonce !== nonce || r.seq !== seq || !PHASE_ORDER.includes(r.phase) || r.phase === 'prepared' || !SHA_RE.test(r.previousSha256) || text !== `${JSON.stringify(r)}\n`) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_NONCANONICAL', 'phase fields');
    phases.push({ ...r, sha256: createHash('sha256').update(text).digest('hex') });
  }
  phases.sort((a, b) => a.seq - b.seq);
  let previous = createHash('sha256').update(intentText).digest('hex');
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i];
    if (p.seq !== i + 1 || p.phase !== PHASE_ORDER[i + 1] || p.previousSha256 !== previous) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_CHAIN', 'phase chain');
    previous = p.sha256;
  }
  if (!phases.length) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_EMPTY', 'no tail');
  const tail = phases[phases.length - 1];
  return { intent, intentSha256: createHash('sha256').update(intentText).digest('hex'), latestPhase: tail.phase, tailSha256: tail.sha256 };
}
function boundedMeta(root) {
  const rootSt = fs.lstatSync(root);
  if (!rootSt.isDirectory() || rootSt.isSymbolicLink() || fs.realpathSync(root) !== root) fail('FORWARD_INSTALLED_REVALIDATE_TREE_UNSAFE', 'root unsafe');
  let files = 0; let dirs = 0; let total = 0; let entries = 0; const metaEntries = [];
  (function walk(dir, depth) {
    if (depth > 32) fail('FORWARD_INSTALLED_REVALIDATE_TREE_LIMIT', 'depth limit');
    for (const name of fs.readdirSync(dir).sort()) {
      entries += 1; if (entries > 10_000) fail('FORWARD_INSTALLED_REVALIDATE_TREE_LIMIT', 'entry limit');
      const abs = path.join(dir, name); const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) fail('FORWARD_INSTALLED_REVALIDATE_TREE_UNSAFE', 'symlink');
      if (st.isDirectory()) {
        dirs += 1; metaEntries.push({ rel: path.relative(root, abs).split(path.sep).join('/'), type: 'dir', dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
        walk(abs, depth + 1);
      } else if (st.isFile()) {
        if (st.nlink !== 1 || st.size > 256 * 1024 * 1024) fail('FORWARD_INSTALLED_REVALIDATE_TREE_UNSAFE', 'file unsafe');
        files += 1; total += st.size; if (total > 2 * 1024 * 1024 * 1024) fail('FORWARD_INSTALLED_REVALIDATE_TREE_LIMIT', 'bytes limit');
        metaEntries.push({ rel: path.relative(root, abs).split(path.sep).join('/'), type: 'file', dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
      } else fail('FORWARD_INSTALLED_REVALIDATE_TREE_UNSAFE', 'type');
    }
  })(root, 0);
  metaEntries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { rootIdentity: { dev: rootSt.dev, ino: rootSt.ino, mode: rootSt.mode }, fileCount: files, dirCount: dirs, totalBytes: total, entries: metaEntries };
}
function sameMeta(a, b) {
  return JSON.stringify(a && a.rootIdentity) === JSON.stringify(b && b.rootIdentity)
    && a.fileCount === b.fileCount && a.dirCount === b.dirCount && a.totalBytes === b.totalBytes
    && JSON.stringify(a.entries) === JSON.stringify(b.entries);
}
export async function observeForwardInstalled({ dataDir, instanceId, nonce, locks, lockToken, lock, expectedPhaseTailSha256 = null, authority = null, issueProof = true } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || path.normalize(dataDir) !== dataDir || dataDir.includes('\0')) fail('FORWARD_INSTALLED_DATA_DIR_INVALID', 'dataDir invalid');
  if (typeof issueProof !== 'boolean') fail('FORWARD_INSTALLED_SCHEMA_INVALID', 'issueProof 必须 boolean');
  if (expectedPhaseTailSha256 !== null && !/^[0-9a-f]{64}$/.test(expectedPhaseTailSha256)) fail('FORWARD_INSTALLED_PHASE_TAIL_INVALID', 'expectedPhaseTailSha256 非法');
  if(issueProof && (!expectedPhaseTailSha256||!authority))fail('FORWARD_INSTALLED_PROOF_EVIDENCE_REQUIRED','issued proof requires actual journal authority and phase tail');
  const lockFacts = validateLock(lock);
  const binding = readGenerationBindingRecord({ dataDir, instanceId, nonce });
  if (binding.status !== 'binding_record_read') fail('FORWARD_INSTALLED_BINDING_MISSING', 'actual binding 缺失/不可读');
  const plan = binding.record.envelope.plan;
  if (plan.instanceId !== instanceId || plan.nonce !== nonce) fail('FORWARD_INSTALLED_BINDING_PLAN_MISMATCH', 'binding plan path 不一致');
  if (plan.lock.operationId !== lockFacts.operationId || plan.lock.purpose !== lockFacts.purpose) fail('FORWARD_INSTALLED_LOCK_PLAN_MISMATCH', 'lock 与 binding plan.lock 不一致');
  assertLease(locks, instanceId, lockToken, lockFacts, 'before');

  const journal = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce, authority });
  if(issueProof && !journal.initialDurability)fail('FORWARD_INSTALLED_PROOF_EVIDENCE_REQUIRED','actual durable journal authority required');
  if (journal.latestPhase !== 'new_installed') fail('FORWARD_INSTALLED_PHASE_MISMATCH', 'journal latestPhase 必须 new_installed');
  const phases = journal.phases.map((p) => p.phase);
  if (phases.length !== 2 || phases[0] !== 'old_moved' || phases[1] !== 'new_installed') fail('FORWARD_INSTALLED_PHASE_CHAIN_INVALID', 'phase 链必须 old_moved→new_installed');
  const tail = journal.phases[journal.phases.length - 1];
  if (expectedPhaseTailSha256 !== null && tail.sha256 !== expectedPhaseTailSha256) fail('FORWARD_INSTALLED_PHASE_TAIL_MISMATCH', 'phase tail sha 不一致');
  if (journal.intentSha256 !== binding.record.intentSha256) fail('FORWARD_INSTALLED_INTENT_MISMATCH', 'journal intent sha 与 binding 不一致');
  for (const [k, v] of [['oldGenerationId', plan.oldGenerationId], ['newGenerationId', plan.newGenerationId], ['oldReceiptId', plan.oldReceiptId], ['newReceiptId', plan.newReceiptId]]) {
    if (journal.intent[k] !== v) fail('FORWARD_INSTALLED_JOURNAL_PLAN_MISMATCH', `journal ${k} 与 plan 不一致`);
  }

  const roles = binding.record.envelope.roles;
  const activeRoot = path.join(dataDir, roles.old.relativePath);
  const retainedRoot = path.join(dataDir, roles.retained.relativePath);
  const stagingRoot = path.join(dataDir, roles.candidate.relativePath);
  ensureAbsent(stagingRoot);
  const active = await collectGenerationTreeBaseline({ root: activeRoot, label: 'active' });
  const retained = await collectGenerationTreeBaseline({ root: retainedRoot, label: 'retained' });
  if(issueProof){
    for(const [tree,hash,size] of [[active,plan.newArtifactSha256,plan.newArtifactSize],[retained,plan.oldArtifactSha256,plan.oldArtifactSize]]){
      if(!tree.entries.some(e=>e.rel==='server/server.jar'&&e.type==='file'&&e.sha256===hash&&e.size===size))fail('FORWARD_INSTALLED_ARTIFACT_MISMATCH','actual core bytes must match receipt');
    }
  }
  const rebuilt = buildManagedBaselineEnvelope({
    plan,
    managedRoot: dataDir,
    oldBaseline: syntheticRoot(retained, activeRoot),
    candidateBaseline: syntheticRoot(active, path.join(dataDir, roles.candidate.relativePath)),
  });
  if (!sameDigest(binding.record.envelope.roles.old, rebuilt.roles.old)) fail('FORWARD_INSTALLED_RETAINED_TREE_MISMATCH', 'retained 与 binding.old 不一致');
  if (!sameDigest(binding.record.envelope.roles.candidate, rebuilt.roles.candidate)) fail('FORWARD_INSTALLED_ACTIVE_TREE_MISMATCH', 'active 与 binding.candidate 不一致');
  ensureAbsent(stagingRoot);
  assertLease(locks, instanceId, lockToken, lockFacts, 'after');

  await recheckGenerationTreeBaseline({root:activeRoot,baseline:active});
  await recheckGenerationTreeBaseline({root:retainedRoot,baseline:retained});
  const bindingAfter = readGenerationBindingRecord({ dataDir, instanceId, nonce });
  if (bindingAfter.status !== 'binding_record_read' || bindingAfter.recordSha256 !== binding.recordSha256) fail('FORWARD_INSTALLED_BINDING_CHANGED', 'binding 在观察期间变化');
  const journalAfter = await readGenerationPhases({ journalParent: path.join(dataDir, 'generation-journal'), instanceId, nonce, authority });
  const tailAfter = journalAfter.phases.length ? journalAfter.phases[journalAfter.phases.length - 1].sha256 : null;
  if (journalAfter.latestPhase !== 'new_installed' || tailAfter !== tail.sha256) fail('FORWARD_INSTALLED_JOURNAL_CHANGED', 'journal tail 在观察期间变化');

  ensureAbsent(stagingRoot);
  assertLease(locks,instanceId,lockToken,lockFacts,'before-return');
  const facts = {
    status: 'forward_installed_observed', matched: true, phase: 'new_installed',
    dataDir, instanceId, nonce, migrationId: binding.record.migrationId,
    bindingSha256: binding.recordSha256, intentSha256: binding.record.intentSha256, phaseTailSha256: tail.sha256,
    terminalOperationId: plan.lock.operationId, lockPurpose: plan.lock.purpose,
    active: { contentDigest: rebuilt.roles.candidate.contentDigest, identityDigest: rebuilt.roles.candidate.identityDigest },
    retained: { contentDigest: rebuilt.roles.old.contentDigest, identityDigest: rebuilt.roles.old.identityDigest },
    activeMeta: { rootIdentity: active.rootIdentity, fileCount: active.fileCount, dirCount: active.dirCount, totalBytes: active.totalBytes, entries: identityEntries(active) },
    retainedMeta: { rootIdentity: retained.rootIdentity, fileCount: retained.fileCount, dirCount: retained.dirCount, totalBytes: retained.totalBytes, entries: identityEntries(retained) },
    stagingAbsent: true,
    snapshotOnly: true, noWrites: true, noDbWrites: true, noJvmStart: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
  };
  const proof = issueProof ? mint(facts, { locks, lockToken }) : null;
  return deepFreeze({ schemaVersion: 1, ...facts, ...(proof ? { proof } : {}) });
}

export function revalidateObservedForwardInstalled(proof, expected = null, leaseArg = null) {
  const facts = CAPABILITIES.get(proof);
  if (!facts) fail('FORWARD_INSTALLED_PROOF_INVALID', 'proof 不是本模块 minted 对象');
  const lease = PRIVATE_LEASES.get(proof);
  if (!lease) fail('FORWARD_INSTALLED_LEASE_UNBOUND', 'proof 未绑定 live lease');
  if (leaseArg !== null) {
    if (!leaseArg || leaseArg.locks !== lease.locks || leaseArg.lockToken !== lease.lockToken) fail('FORWARD_INSTALLED_LEASE_REFERENCE_MISMATCH', 'third-argument lease 必须 exact same locks reference/token');
  }
  const lockFacts = { operationId: facts.terminalOperationId, purpose: facts.lockPurpose };
  assertLease(lease.locks, facts.instanceId, lease.lockToken, lockFacts, 'revalidate-before');

  const binding = readGenerationBindingRecord({ dataDir: facts.dataDir, instanceId: facts.instanceId, nonce: facts.nonce });
  if (binding.status !== 'binding_record_read' || binding.recordSha256 !== facts.bindingSha256 || binding.record.intentSha256 !== facts.intentSha256 || binding.record.migrationId !== facts.migrationId) {
    fail('FORWARD_INSTALLED_REVALIDATE_BINDING_CHANGED', 'actual binding changed since verify');
  }
  const journal = readJournalSync(facts.dataDir, facts.instanceId, facts.nonce);
  if (journal.latestPhase !== 'new_installed' || journal.tailSha256 !== facts.phaseTailSha256 || journal.intentSha256 !== facts.intentSha256) {
    fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_CHANGED', 'actual journal changed since verify');
  }
  const plan = binding.record.envelope.plan;
  for (const [k, v] of [['oldGenerationId', plan.oldGenerationId], ['newGenerationId', plan.newGenerationId], ['oldReceiptId', plan.oldReceiptId], ['newReceiptId', plan.newReceiptId]]) {
    if (journal.intent[k] !== v) fail('FORWARD_INSTALLED_REVALIDATE_JOURNAL_PLAN_MISMATCH', `journal ${k} 与 plan 不一致`);
  }
  const roles = binding.record.envelope.roles;
  const activeRoot = path.join(facts.dataDir, roles.old.relativePath);
  const retainedRoot = path.join(facts.dataDir, roles.retained.relativePath);
  const stagingRoot = path.join(facts.dataDir, roles.candidate.relativePath);
  ensureAbsent(stagingRoot);
  const activeMeta = boundedMeta(activeRoot); const retainedMeta = boundedMeta(retainedRoot);
  if (!sameMeta(facts.activeMeta, activeMeta)) fail('FORWARD_INSTALLED_REVALIDATE_ACTIVE_META_MISMATCH', 'active identity metadata changed');
  if (!sameMeta(facts.retainedMeta, retainedMeta)) fail('FORWARD_INSTALLED_REVALIDATE_RETAINED_META_MISMATCH', 'retained identity metadata changed');
  ensureAbsent(stagingRoot);
  assertLease(lease.locks, facts.instanceId, lease.lockToken, lockFacts, 'revalidate-after');

  if (expected !== null) {
    if (!expected || typeof expected !== 'object' || Array.isArray(expected)) fail('FORWARD_INSTALLED_EXPECTED_INVALID', 'expected 必须 object');
    for (const [k, v] of Object.entries(expected)) {
      if (!(k in facts)) fail('FORWARD_INSTALLED_EXPECTED_UNKNOWN', `expected 字段 ${k} 不在 facts`);
      if (JSON.stringify(facts[k]) !== JSON.stringify(v)) fail('FORWARD_INSTALLED_EXPECTED_MISMATCH', `facts ${k} 与 expected 不一致`);
    }
  }
  return deepFreeze({
    schemaVersion: 1, status: 'forward_installed_capability_revalidated', facts,
    actual: { bindingSha256: binding.recordSha256, phaseTailSha256: journal.tailSha256, activeMeta, retainedMeta, stagingAbsent: true },
    leaseBound: true, leaseLive: true, snapshotOnly: true, noWrites: true, noDbWrites: true, noJvmStart: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
  });
}

export function assertObservedForwardInstalled(proof) {
  const facts = CAPABILITIES.get(proof);
  if (!facts) fail('FORWARD_INSTALLED_PROOF_INVALID', 'proof 不是本模块 minted 对象');
  return deepFreeze({
    schemaVersion: 1, status: 'forward_installed_observed', verified: true, nominalProof: true,
    ...facts, snapshotOnly: true, noWrites: true,
    authorization: false, publicationAuthorized: false, startAuthorized: false, automaticRecovery: false,
  });
}
