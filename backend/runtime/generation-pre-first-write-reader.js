// Round80 private bounded PAIRED reader for the R78 writer output. It reads one
// canonical evidence file, pairs it with plan/intent IDs, validates via R76, and
// checks exact live lease before/after. No authorization/endpoint/recovery.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildPreFirstWritePublicationPlan, validatePreFirstWritePublicationEvidence } from './generation-pre-first-write-evidence.js';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_BYTES = 4 * 1024 * 1024;
const TMP_PREFIX = '.prewrite-tmp-';
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function same(a, b) { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
function diagnostic(reason, extra = {}) {
  return Object.freeze({ schemaVersion: 1, status: 'diagnostic', reason, evidence: null, authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true, ...extra });
}
function canonicalEvidence(e) {
  const files = e.lastWorld.files.map((f) => ({ rel: f.rel, size: f.size, sha256: f.sha256 }));
  const side = (s) => ({ generationId: s.generationId, receiptId: s.receiptId, artifactSha256: s.artifactSha256, rootRealpath: s.rootRealpath, dev: s.dev, ino: s.ino, worldDigest: s.worldDigest });
  return {
    schemaVersion: 1, proofKind: e.proofKind, evidenceId: e.evidenceId, instanceId: e.instanceId, nonce: e.nonce,
    lastWorld: { worldRelPath: e.lastWorld.worldRelPath, digest: e.lastWorld.digest, files, rootRealpath: e.lastWorld.rootRealpath, dev: e.lastWorld.dev, ino: e.lastWorld.ino },
    old: side(e.old), candidate: side(e.candidate),
    retainedOld: { present: e.retainedOld.present, identityOnly: e.retainedOld.identityOnly, rootRealpath: e.retainedOld.rootRealpath, dev: e.retainedOld.dev, ino: e.retainedOld.ino },
    launch: { state: e.launch.state, candidateStarted: e.launch.candidateStarted, candidatePid: e.launch.candidatePid },
    lock: { operationId: e.lock.operationId, purpose: e.lock.purpose },
  };
}
function canonicalRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || root.includes('\0')) fail('PREWRITE_READER_ROOT_INVALID', 'journalRoot 非 canonical');
  let st; try { st = fs.lstatSync(root); } catch { fail('PREWRITE_READER_ROOT_INVALID', 'journalRoot 不存在'); }
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(root) !== root) fail('PREWRITE_READER_ROOT_INVALID', 'journalRoot 不安全');
}
function revalidatePlan(plan) {
  if (!plan || typeof plan !== 'object') fail('PREWRITE_READER_PLAN_REQUIRED', 'plan 缺失');
  const rebuilt = buildPreFirstWritePublicationPlan({ instanceId: plan.instanceId, journal: plan.journal, slots: plan.slots, lock: plan.lock });
  if (JSON.stringify(rebuilt) !== JSON.stringify(plan)) fail('PREWRITE_READER_PLAN_INVALID', 'plan 非 canonical/deterministic');
  return rebuilt;
}
function assertLease(locks, plan, token, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('PREWRITE_READER_LOCK_REQUIRED', '需要活 lease/assertOwned');
  let details;
  try { details = locks.assertOwned(plan.instanceId, token, { purpose: plan.lock.purpose }); }
  catch { fail('PREWRITE_READER_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== plan.lock.purpose || details.holderOperationId !== plan.lock.operationId) {
    fail('PREWRITE_READER_LOCK_BINDING_MISMATCH', `${phase} lease operation/purpose 与 plan 不一致`);
  }
}

export function readPreFirstWriteEvidence({ journalRoot, plan, locks, lockToken } = {}) {
  plan = revalidatePlan(plan);
  canonicalRoot(journalRoot);
  assertLease(locks, plan, lockToken, 'before');
  const diag = (reason, extra = {}) => { assertLease(locks, plan, lockToken, 'after'); return diagnostic(reason, extra); };
  const instanceDir = path.join(journalRoot, plan.instanceId);
  const journalRootPre = fs.lstatSync(journalRoot);
  let idir; try { idir = fs.lstatSync(instanceDir); } catch (e) { if (e.code === 'ENOENT') { assertLease(locks, plan, lockToken, 'after-missing'); return diag('NOT_FOUND'); } if (e.code === 'EACCES') return diag('INSTANCE_DIR_ACCESS_DENIED'); return diag('INSTANCE_DIR_UNAVAILABLE'); }
  if (!idir.isDirectory() || idir.isSymbolicLink() || fs.realpathSync(instanceDir) !== instanceDir) return diag('INSTANCE_DIR_UNSAFE');
  let entries; try { entries = fs.readdirSync(instanceDir); } catch (e) { return diag(e.code === 'EACCES' ? 'INSTANCE_DIR_ACCESS_DENIED' : 'INSTANCE_DIR_UNREADABLE'); }
  const tempLeftovers = entries.filter((n) => n.startsWith(TMP_PREFIX));
  const final = path.join(instanceDir, `${plan.journal.nonce}.pre-first-write.json`);
  let lst; try { lst = fs.lstatSync(final); } catch (e) { if (e.code === 'ENOENT') { assertLease(locks, plan, lockToken, 'after-missing'); return diag('NOT_FOUND', { crashLeftover: tempLeftovers.length > 0 }); } if (e.code === 'EACCES') return diag('FINAL_ACCESS_DENIED', { crashLeftover: tempLeftovers.length > 0 }); return diag('FINAL_UNAVAILABLE', { crashLeftover: tempLeftovers.length > 0 }); }
  if (lst.isSymbolicLink()) return diag('FINAL_SYMLINK', { crashLeftover: tempLeftovers.length > 0 });
  if (!lst.isFile()) return diag('FINAL_NOT_FILE', { crashLeftover: tempLeftovers.length > 0 });
  if (lst.nlink !== 1) return diag('FINAL_LINKED', { crashLeftover: tempLeftovers.length > 0, nlink: lst.nlink });
  if ((lst.mode & 0o777) !== 0o444 || lst.size <= 0 || lst.size > MAX_BYTES) return diag('FINAL_METADATA_INVALID', { crashLeftover: tempLeftovers.length > 0 });
  let fd = null; let text; let postSnapshot = null;
  try {
    fd = fs.openSync(final, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== lst.dev || pre.ino !== lst.ino || pre.size !== lst.size) return diag('FINAL_CHANGED');
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) return diag('FINAL_CHANGED'); pos += n; }
    const post = fs.fstatSync(fd); if (!same(post, pre)) return diag('FINAL_CHANGED'); postSnapshot = post;
    fs.closeSync(fd); fd = null;
    const after = fs.lstatSync(final); if (!after.isFile() || after.isSymbolicLink() || !same(after, post)) return diag('FINAL_CHANGED');
    text = buf.toString('utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return diag('CORRUPT_JSON', { crashLeftover: tempLeftovers.length > 0 }); }
  let canonical; let validation;
  try {
    canonical = canonicalEvidence(parsed);
    if (text !== `${JSON.stringify(canonical)}\n`) return diag('NONCANONICAL_BYTES', { crashLeftover: tempLeftovers.length > 0 });
    if (parsed.instanceId !== plan.instanceId || parsed.nonce !== plan.journal.nonce) return diag('INTENT_PAIR_MISMATCH', { crashLeftover: tempLeftovers.length > 0 });
    validation = validatePreFirstWritePublicationEvidence({ plan, evidence: parsed });
  } catch { return diag('VALIDATION_FAILED', { crashLeftover: tempLeftovers.length > 0 }); }
  assertLease(locks, plan, lockToken, 'after');
  const journalRootPost = fs.lstatSync(journalRoot); const instanceDirPost = fs.lstatSync(instanceDir); const finalPost = fs.lstatSync(final);
  if (!same(journalRootPre, journalRootPost) || !same(idir, instanceDirPost) || !same(finalPost, postSnapshot)) return diagnostic('READ_CHANGED_AFTER_LEASE');
  return Object.freeze({
    schemaVersion: 1, status: 'evidence_read', reason: 'PAIRED_CANONICAL_EVIDENCE',
    evidence: Object.freeze(parsed), evidenceSha256: sha(text),
    validation, crashLeftover: tempLeftovers.length > 0,
    diagnostics: Object.freeze({ temporaryFiles: tempLeftovers.length, linked: false }),
    authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true,
  });
}
