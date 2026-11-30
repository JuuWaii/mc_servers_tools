// Round65/QA read-only generation filesystem observer. It never moves/creates
// anything. Exact old/new generation witness (identity + per-path content) is
// supplied by a private caller and tied only to intent generation IDs, never to
// a new-export target/newInstanceId (different semantics).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const MAX_ENTRIES = 10_000;
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function same(a, b) { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function uuid(v, label) { if (typeof v !== 'string' || !UUID_RE.test(v)) fail('GENERATION_OBSERVER_INVALID', `${label} UUID 非法`); }
function canonicalRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || rel.endsWith('/') || rel.includes('//')) return null;
  const parts = rel.split('/');
  return parts.some((p) => !p || p === '.' || p === '..') ? null : rel;
}
function digest(files) { return createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex'); }

async function canonicalParent(p, label) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || path.normalize(p) !== p || p.includes('\0')) fail('GENERATION_OBSERVER_PATH_INVALID', `${label} 必须 canonical 绝对路径`);
  const parent = path.dirname(p);
  let st;
  try { st = await fsp.lstat(parent); } catch { fail('GENERATION_OBSERVER_PATH_INVALID', `${label} 父目录不存在`); }
  if (!st.isDirectory() || st.isSymbolicLink() || (await fsp.realpath(parent)) !== parent) fail('GENERATION_OBSERVER_PATH_INVALID', `${label} 父目录不安全`);
}
async function identity(p) {
  let lst;
  try { lst = await fsp.lstat(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (lst.isSymbolicLink() || !lst.isDirectory()) fail('GENERATION_OBSERVER_UNSAFE', `路径不是真实目录：${p}`);
  if ((await fsp.realpath(p)) !== p) fail('GENERATION_OBSERVER_UNSAFE', `路径非 canonical：${p}`);
  let h = null;
  try {
    h = await fsp.open(p, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const st = await h.stat();
    if (!st.isDirectory() || !same(st, lst)) fail('GENERATION_OBSERVER_UNSAFE', '目录 lstat-open 身份不一致');
    await h.close(); h = null;
    const post = await fsp.lstat(p);
    if (!post.isDirectory() || post.isSymbolicLink() || !same(post, st)) fail('GENERATION_OBSERVER_UNSAFE', '目录 lstat-post 身份不一致');
    return Object.freeze({ path: p, dev: post.dev, ino: post.ino, mode: post.mode, nlink: post.nlink, mtimeMs: post.mtimeMs, ctimeMs: post.ctimeMs });
  } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
}
function assertDisjoint(paths) {
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      if (paths[i] === paths[j]) fail('GENERATION_OBSERVER_PATH_INVALID', 'root/oldgen/stage 路径不能相同');
      if (paths[i].startsWith(`${paths[j]}${path.sep}`) || paths[j].startsWith(`${paths[i]}${path.sep}`)) fail('GENERATION_OBSERVER_PATH_INVALID', 'root/oldgen/stage 不能父子重叠');
    }
  }
}
function validIntent(intent) {
  if (!intent || typeof intent !== 'object') fail('GENERATION_OBSERVER_INTENT_REQUIRED', '需要 generation intent identity');
  uuid(intent.instanceId, 'intent.instanceId'); uuid(intent.nonce, 'intent.nonce');
  uuid(intent.oldGenerationId, 'intent.oldGenerationId'); uuid(intent.newGenerationId, 'intent.newGenerationId');
  if (intent.oldGenerationId === intent.newGenerationId) fail('GENERATION_OBSERVER_INVALID', 'intent old/new generation 必须 distinct');
}
function validWitness(witness, intent) {
  if (!witness || typeof witness !== 'object') fail('GENERATION_OBSERVER_WITNESS_REQUIRED', '需要 old/new generation witness');
  for (const side of ['old', 'new']) {
    const w = witness[side];
    if (!w || typeof w !== 'object') fail('GENERATION_OBSERVER_WITNESS_REQUIRED', `缺 witness.${side}`);
    uuid(w.generationId, `witness.${side}.generationId`);
    if (!Number.isInteger(w.dev) || w.dev < 0 || !Number.isInteger(w.ino) || w.ino <= 0) fail('GENERATION_OBSERVER_INVALID', `witness.${side} dev/ino 非法`);
    if (!Array.isArray(w.files) || w.files.length === 0) fail('GENERATION_OBSERVER_WITNESS_REQUIRED', `witness.${side}.files 必须非空`);
    const seen = new Set();
    for (const f of w.files) {
      const rel = canonicalRel(f.rel);
      if (!rel || seen.has(rel) || !Number.isInteger(f.size) || f.size < 0 || !SHA_RE.test(String(f.sha256))) fail('GENERATION_OBSERVER_INVALID', `witness.${side} file 非法`);
      seen.add(rel);
    }
    if (w.contentDigest !== digest(w.files.map((f) => ({ rel: f.rel, size: f.size, sha256: f.sha256 })))) fail('GENERATION_OBSERVER_INVALID', `witness.${side}.contentDigest 不匹配`);
  }
  const old = witness.old, nw = witness.new;
  if (old.generationId !== intent.oldGenerationId || nw.generationId !== intent.newGenerationId) fail('GENERATION_OBSERVER_IDENTITY_MISMATCH', 'witness generation 与 intent 不一致');
  if (old.dev !== nw.dev || old.ino === nw.ino) fail('GENERATION_OBSERVER_IDENTITY_MISMATCH', 'witness old/new 必须 same-dev、distinct ino');
}

async function contentOf(root, witnessedRootStat) {
  const rootPre = await fsp.lstat(root);
  if (!rootPre.isDirectory() || rootPre.isSymbolicLink()) fail('GENERATION_OBSERVER_UNSAFE', 'content root 不安全');
  if (!same(rootPre, witnessedRootStat)) fail('GENERATION_OBSERVER_CHANGED', 'content root 与初始身份不一致');
  const files = [];
  let entries = 0;
  const walk = async (dir, relDir) => {
    const dirPre = await fsp.lstat(dir);
    const list = await fsp.readdir(dir, { withFileTypes: true });
    entries += list.length; if (entries > MAX_ENTRIES) fail('GENERATION_OBSERVER_LIMIT', '条目超限');
    for (const ent of list) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (!canonicalRel(rel)) fail('GENERATION_OBSERVER_UNSAFE', 'rel 非 canonical');
      const abs = path.join(dir, ent.name);
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail('GENERATION_OBSERVER_UNSAFE', 'symlink/非普通文件');
      if (st.isDirectory()) await walk(abs, rel);
      else {
        if (st.nlink !== 1 || st.size > MAX_FILE_BYTES) fail('GENERATION_OBSERVER_UNSAFE', 'file nlink/size 不安全');
        let h = await fsp.open(abs, fs.constants.O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const fsSt = await h.stat(); if (fsSt.dev !== st.dev || fsSt.ino !== st.ino || fsSt.size !== st.size) fail('GENERATION_OBSERVER_UNSAFE', 'file 身份变化');
          const hash = createHash('sha256'); const buf = Buffer.allocUnsafe(1 << 20); let pos = 0;
          while (pos < fsSt.size) { const { bytesRead } = await h.read(buf, 0, Math.min(buf.length, fsSt.size - pos), pos); if (bytesRead <= 0) fail('GENERATION_OBSERVER_UNSAFE', 'file EOF'); hash.update(buf.subarray(0, bytesRead)); pos += bytesRead; }
          const post = await h.stat();
          if (!same(post, fsSt)) fail('GENERATION_OBSERVER_CHANGED', 'file read 期间变化');
          await h.close(); h = null;
          const postLstat = await fsp.lstat(abs);
          if (!postLstat.isFile() || postLstat.isSymbolicLink() || !same(postLstat, post)) fail('GENERATION_OBSERVER_CHANGED', 'file lstat-post 身份不一致');
          files.push({ rel, size: fsSt.size, sha256: hash.digest('hex') });
        } finally { if (h !== null) { try { await h.close(); } catch { /* ignore */ } } }
      }
    }
    const dirPost = await fsp.lstat(dir);
    if (!dirPost.isDirectory() || dirPost.isSymbolicLink() || !same(dirPre, dirPost)) fail('GENERATION_OBSERVER_CHANGED', 'dir scan 期间身份变化');
  };
  await walk(root, '');
  const rootPost = await fsp.lstat(root);
  if (!rootPost.isDirectory() || rootPost.isSymbolicLink() || !same(rootPre, rootPost)) fail('GENERATION_OBSERVER_CHANGED', 'root scan 期间身份变化');
  files.sort((a, b) => a.rel < b.rel ? -1 : 1);
  return { files, contentDigest: digest(files) };
}
function matchGeneration(observed, witness) {
  if (!observed) return null;
  if (observed.identity.dev !== witness.dev || observed.identity.ino !== witness.ino) return { matched: false, reason: 'IDENTITY' };
  if (observed.content.contentDigest !== witness.contentDigest) return { matched: false, reason: 'CONTENT' };
  if (JSON.stringify(observed.content.files) !== JSON.stringify(witness.files.slice().sort((a, b) => a.rel < b.rel ? -1 : 1))) return { matched: false, reason: 'CONTENT_PATHS' };
  return { matched: true };
}

export async function observeGenerationFilesystem({ instanceRoot, oldGenerationRoot, stagingRoot, intent, witness } = {}) {
  for (const [p, label] of [[instanceRoot, 'instanceRoot'], [oldGenerationRoot, 'oldGenerationRoot'], [stagingRoot, 'stagingRoot']]) await canonicalParent(p, label);
  assertDisjoint([instanceRoot, oldGenerationRoot, stagingRoot]);
  validIntent(intent); validWitness(witness, intent);
  const rootId = await identity(instanceRoot); const oldId = await identity(oldGenerationRoot); const stageId = await identity(stagingRoot);
  const present = [rootId, oldId, stageId].filter(Boolean);
  if (present.length > 1 && new Set(present.map((x) => x.dev)).size !== 1) {
    return Object.freeze({ status: 'generation_fs_observed_unknown', observed: Object.freeze({ fs: 'unknown', oldRootPresent: false, oldGenerationPresent: false, newRootPresent: false, stagingPresent: false }), identities: Object.freeze({ root: rootId, oldgen: oldId, stage: stageId }), sameDevice: false, moveSupported: false, moveReason: 'NO_PORTABLE_EXCLUSIVE_DIR_RENAME', authorization: false, publicationAuthorized: false, noWrites: true, witnessState: 'CROSS_DEVICE' });
  }
  const rootContent = rootId ? await contentOf(instanceRoot, rootId) : null;
  const oldContent = oldId ? await contentOf(oldGenerationRoot, oldId) : null;
  const stageContent = stageId ? await contentOf(stagingRoot, stageId) : null;
  const rootMatchOld = rootId ? matchGeneration({ identity: rootId, content: rootContent }, witness.old) : null;
  const rootMatchNew = rootId ? matchGeneration({ identity: rootId, content: rootContent }, witness.new) : null;
  const oldgenMatchOld = oldId ? matchGeneration({ identity: oldId, content: oldContent }, witness.old) : null;
  const stageMatchNew = stageId ? matchGeneration({ identity: stageId, content: stageContent }, witness.new) : null;
  let fs = 'unknown'; let witnessState = 'UNWITNESSED_OR_MISMATCH';
  if (rootMatchOld?.matched && !oldId && stageMatchNew?.matched) { fs = 'old_intact'; witnessState = 'OLD_ROOT_NEW_STAGE'; }
  else if (!rootId && oldgenMatchOld?.matched && stageMatchNew?.matched) { fs = 'old_moved'; witnessState = 'OLDGEN_NEW_STAGE'; }
  else if (rootMatchNew?.matched && oldgenMatchOld?.matched && !stageId) { fs = 'new_installed'; witnessState = 'NEW_ROOT_OLDGEN'; }
  else if (!rootId && oldgenMatchOld?.matched && !stageId) { fs = 'oldgen_only'; witnessState = 'OLDGEN_ONLY'; }
  else if (rootMatchNew?.matched && !oldId && !stageId) { fs = 'new_only_after_cleanup'; witnessState = 'NEW_ROOT_ONLY'; }
  const parts = { rootMatchOld: rootMatchOld?.matched ?? false, rootMatchNew: rootMatchNew?.matched ?? false, oldgenMatchOld: oldgenMatchOld?.matched ?? false, stageMatchNew: stageMatchNew?.matched ?? false };
  // Flags are witness-qualified, not mere path existence.
  const flags = {
    fs,
    oldRootPresent: parts.rootMatchOld === true,
    oldGenerationPresent: parts.oldgenMatchOld === true,
    newRootPresent: parts.rootMatchNew === true,
    stagingPresent: parts.stageMatchNew === true,
  };
  if (fs === 'unknown') witnessState = 'NO_WITNESSED_IDENTITY_CONTENT';
  const frozenIds = Object.freeze({
    root: rootId ? Object.freeze({ ...rootId }) : null,
    oldgen: oldId ? Object.freeze({ ...oldId }) : null,
    stage: stageId ? Object.freeze({ ...stageId }) : null,
  });
  return Object.freeze({
    status: fs === 'unknown' ? 'generation_fs_observed_unknown' : 'generation_fs_observed',
    observed: Object.freeze(flags),
    identities: frozenIds,
    sameDevice: true, moveSupported: false, moveReason: 'NO_PORTABLE_EXCLUSIVE_DIR_RENAME',
    authorization: false, publicationAuthorized: false, noWrites: true,
    witnessState, witnessMatches: Object.freeze(parts),
  });
}
