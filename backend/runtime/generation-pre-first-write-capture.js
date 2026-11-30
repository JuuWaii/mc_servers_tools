// Round77 private READ-ONLY real-FS capture for pre-first-write publication
// evidence. It derives world-relative hashes and world dir identity from the
// actual old/candidate trees; callers cannot supply world inode/files/root.
// Exact live lease (assertOwned) is checked before and after. No writes/DB/HTTP.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { buildPreFirstWritePublicationPlan, validatePreFirstWritePublicationEvidence } from './generation-pre-first-write-evidence.js';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 32;
const MAX_REL_PATH = 1024;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_WORLD_REL = 1024;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function same(a, b) { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function relPath(v) {
  if (typeof v !== 'string' || !v || v.includes('\0') || v.includes('\\') || v.startsWith('/') || v.endsWith('/') || v.includes('//')) fail('PREWRITE_CAPTURE_SCHEMA', 'worldRelPath 非 canonical');
  if (v.length > MAX_WORLD_REL) fail('PREWRITE_CAPTURE_LIMIT', 'worldRelPath 长度超限');
  if (v.split('/').some((p) => !p || p === '.' || p === '..')) fail('PREWRITE_CAPTURE_SCHEMA', 'worldRelPath 含空/./..');
  return v;
}
function digest(files) { return createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex'); }
function revalidatePlan(plan) {
  if (!plan || typeof plan !== 'object') fail('PREWRITE_CAPTURE_SCHEMA', 'plan 缺失');
  const rebuilt = buildPreFirstWritePublicationPlan({ instanceId: plan.instanceId, journal: plan.journal, slots: plan.slots, lock: plan.lock });
  if (JSON.stringify(rebuilt) !== JSON.stringify(plan)) fail('PREWRITE_CAPTURE_SCHEMA', 'plan 非 canonical/deterministic');
  return plan;
}
async function rootIdentity(root, expected, label) {
  let lst;
  try { lst = await fsp.lstat(root); } catch { fail('PREWRITE_CAPTURE_ROOT_UNSAFE', `${label} 不存在`); }
  if (!lst.isDirectory() || lst.isSymbolicLink()) fail('PREWRITE_CAPTURE_ROOT_UNSAFE', `${label} 非真实目录`);
  if ((await fsp.realpath(root)) !== root) fail('PREWRITE_CAPTURE_ROOT_UNSAFE', `${label} 非 canonical`);
  if (lst.dev !== expected.dev || lst.ino !== expected.ino) fail('PREWRITE_CAPTURE_ROOT_IDENTITY_MISMATCH', `${label} dev/ino 不匹配 plan`);
  let h = null;
  try {
    h = await fsp.open(root, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const st = await h.stat();
    if (!st.isDirectory() || !same(st, lst)) fail('PREWRITE_CAPTURE_ROOT_UNSAFE', `${label} 身份变化`);
    await h.close(); h = null;
    const post = await fsp.lstat(root);
    if (!post.isDirectory() || !same(post, st)) fail('PREWRITE_CAPTURE_CHANGED', `${label} 扫描前变化`);
    return post;
  } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}
async function scanTree(root, label) {
  const files = []; let entries = 0; let total = 0;
  const rootPre = await fsp.lstat(root);
  const walk = async (dir, relDir, depth) => {
    if (depth > MAX_DEPTH) fail('PREWRITE_CAPTURE_LIMIT', '目录深度超限');
    const dirPre = await fsp.lstat(dir);
    const list = await fsp.readdir(dir, { withFileTypes: true });
    entries += list.length; if (entries > MAX_ENTRIES) fail('PREWRITE_CAPTURE_LIMIT', '条目超限');
    for (const ent of list) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (rel.length > MAX_REL_PATH) fail('PREWRITE_CAPTURE_LIMIT', 'rel 超限');
      const abs = path.join(dir, ent.name);
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail('PREWRITE_CAPTURE_WORLD_UNSAFE', `symlink/非普通文件：${rel}`);
      if (st.isDirectory()) { await walk(abs, rel, depth + 1); continue; }
      if (st.nlink !== 1 || st.size > MAX_FILE_BYTES) fail('PREWRITE_CAPTURE_WORLD_UNSAFE', `file nlink/size 不安全：${rel}`);
      total += st.size; if (total > MAX_TOTAL_BYTES) fail('PREWRITE_CAPTURE_LIMIT', '总大小超限');
      let h = null;
      try {
        h = await fsp.open(abs, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        const fst = await h.stat();
        if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.size !== st.size) fail('PREWRITE_CAPTURE_CHANGED', `file identity 变化：${rel}`);
        const hash = createHash('sha256'); const buf = Buffer.allocUnsafe(1 << 20); let pos = 0;
        while (pos < fst.size) { const { bytesRead } = await h.read(buf, 0, Math.min(buf.length, fst.size - pos), pos); if (bytesRead <= 0) fail('PREWRITE_CAPTURE_CHANGED', 'file EOF'); hash.update(buf.subarray(0, bytesRead)); pos += bytesRead; }
        const post = await h.stat(); if (!same(post, fst)) fail('PREWRITE_CAPTURE_CHANGED', `file 读取期间变化：${rel}`);
        await h.close(); h = null;
        const after = await fsp.lstat(abs); if (!after.isFile() || after.isSymbolicLink() || !same(after, post)) fail('PREWRITE_CAPTURE_CHANGED', `file lstat-post 变化：${rel}`);
        files.push({ rel, size: fst.size, sha256: hash.digest('hex') });
      } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
    }
    const dirPost = await fsp.lstat(dir); if (!dirPost.isDirectory() || !same(dirPre, dirPost)) fail('PREWRITE_CAPTURE_CHANGED', 'dir 扫描期间变化');
  };
  await walk(root, '', 0);
  const rootPost = await fsp.lstat(root); if (!rootPost.isDirectory() || !same(rootPre, rootPost)) fail('PREWRITE_CAPTURE_CHANGED', 'tree root 扫描期间变化');
  files.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  return { files, digest: digest(files) };
}
async function worldIdentity(worldRoot, expectedDev, label) {
  let st;
  try { st = await fsp.lstat(worldRoot); } catch { fail('PREWRITE_CAPTURE_WORLD_UNSAFE', `${label} world 不存在/不可读`); }
  if (!st.isDirectory() || st.isSymbolicLink()) fail('PREWRITE_CAPTURE_WORLD_UNSAFE', `${label} world 不是真实目录`);
  const w = await rootIdentity(worldRoot, { dev: expectedDev, ino: st.ino }, label);
  if (w.dev !== expectedDev) fail('PREWRITE_CAPTURE_WORLD_DEVICE_MISMATCH', `${label} world device 不匹配`);
  return w;
}

function assertLease(locks, plan, token, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('PREWRITE_CAPTURE_LOCK_REQUIRED', '需要活 lease/assertOwned');
  let details;
  try { details = locks.assertOwned(plan.instanceId, token, { purpose: plan.lock.purpose }); }
  catch { fail('PREWRITE_CAPTURE_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== plan.lock.purpose || details.holderOperationId !== plan.lock.operationId) {
    fail('PREWRITE_CAPTURE_LOCK_BINDING_MISMATCH', `${phase} lease operation/purpose 与 plan 不一致`);
  }
}

export async function capturePreFirstWriteEvidence({ plan, locks, lockToken, worldRelPath } = {}) {
  plan = revalidatePlan(plan);
  relPath(worldRelPath);
  assertLease(locks, plan, lockToken, 'before');
  const oldRoot = await rootIdentity(plan.slots.old.rootRealpath, plan.slots.old, 'oldRoot');
  const candidateRoot = await rootIdentity(plan.slots.candidate.rootRealpath, plan.slots.candidate, 'candidateRoot');
  if (oldRoot.dev !== candidateRoot.dev) fail('PREWRITE_CAPTURE_VOLUME_MISMATCH', 'old/candidate 不同 device');
  const expectedOldWorld = path.posix.join(plan.slots.old.rootRealpath, worldRelPath);
  const expectedCandidateWorld = path.posix.join(plan.slots.candidate.rootRealpath, worldRelPath);
  const oldWorld = await worldIdentity(expectedOldWorld, oldRoot.dev, 'oldWorld');
  const candidateWorld = await worldIdentity(expectedCandidateWorld, candidateRoot.dev, 'candidateWorld');
  const oldScan = await scanTree(expectedOldWorld, 'oldWorld');
  const candidateScan = await scanTree(expectedCandidateWorld, 'candidateWorld');
  // Root re-identity after scan; directory metadata is not a full unchanged proof.
  const oldRootAfter = await rootIdentity(plan.slots.old.rootRealpath, plan.slots.old, 'oldRootPostScan');
  const candidateRootAfter = await rootIdentity(plan.slots.candidate.rootRealpath, plan.slots.candidate, 'candidateRootPostScan');
  if (oldRootAfter.dev !== oldRoot.dev || oldRootAfter.ino !== oldRoot.ino || oldRootAfter.mtimeMs !== oldRoot.mtimeMs || oldRootAfter.ctimeMs !== oldRoot.ctimeMs) fail('PREWRITE_CAPTURE_CHANGED', 'oldRoot 扫描后身份变化');
  if (candidateRootAfter.dev !== candidateRoot.dev || candidateRootAfter.ino !== candidateRoot.ino || candidateRootAfter.mtimeMs !== candidateRoot.mtimeMs || candidateRootAfter.ctimeMs !== candidateRoot.ctimeMs) fail('PREWRITE_CAPTURE_CHANGED', 'candidateRoot 扫描后身份变化');
  if (oldScan.digest !== candidateScan.digest || JSON.stringify(oldScan.files) !== JSON.stringify(candidateScan.files)) fail('PREWRITE_CAPTURE_WORLD_MISMATCH', 'old/candidate world 内容不一致');
  assertLease(locks, plan, lockToken, 'after');
  const evidence = {
    schemaVersion: 1, proofKind: 'pre-first-write-publication', evidenceId: randomUUID(),
    instanceId: plan.instanceId, nonce: plan.journal.nonce,
    lastWorld: { worldRelPath, digest: oldScan.digest, files: oldScan.files, rootRealpath: expectedOldWorld, dev: oldWorld.dev, ino: oldWorld.ino },
    old: { ...plan.slots.old, worldDigest: oldScan.digest },
    candidate: { ...plan.slots.candidate, worldDigest: candidateScan.digest },
    retainedOld: { present: true, identityOnly: true, rootRealpath: plan.slots.old.rootRealpath, dev: plan.slots.old.dev, ino: plan.slots.old.ino },
    launch: { state: 'not-started', candidateStarted: false, candidatePid: null },
    lock: { ...plan.lock },
  };
  const validation = validatePreFirstWritePublicationEvidence({ plan, evidence });
  return Object.freeze({ status: 'pre_first_write_evidence_captured', evidence: Object.freeze(evidence), validation });
}
