// Round78 private/test-only durable writer for one captured pre-first-write
// evidence. Canonical bounded bytes, O_EXCL/no-follow temp + hard-link
// no-clobber final, fsync file/parent, exact lease before/after. No endpoints,
// no startup/publication authorization, never replaces crash leftovers.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validatePreFirstWritePublicationEvidence } from './generation-pre-first-write-evidence.js';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_BYTES = 4 * 1024 * 1024;
const TMP_PREFIX = '.prewrite-tmp-';
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
function same(a, b) { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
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
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || root.includes('\0')) fail('PREWRITE_WRITER_ROOT_INVALID', 'journalRoot 非 canonical');
  let st; try { st = fs.lstatSync(root); } catch { fail('PREWRITE_WRITER_ROOT_INVALID', 'journalRoot 不存在'); }
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(root) !== root) fail('PREWRITE_WRITER_ROOT_INVALID', 'journalRoot 不安全');
  return st;
}
function assertLease(locks, plan, token, phase) {
  if (!locks || typeof locks.assertOwned !== 'function' || typeof token !== 'string' || !token) fail('PREWRITE_WRITER_LOCK_REQUIRED', '需要活 lease/assertOwned');
  let details;
  try { details = locks.assertOwned(plan.instanceId, token, { purpose: plan.lock.purpose }); }
  catch { fail('PREWRITE_WRITER_LOCK_LOST', `${phase} lease 不可用`); }
  if (!details || details.holderPurpose !== plan.lock.purpose || details.holderOperationId !== plan.lock.operationId) {
    fail('PREWRITE_WRITER_LOCK_BINDING_MISMATCH', `${phase} lease operation/purpose 与 plan 不一致`);
  }
}
function fsyncDirIdentity(dir) {
  const lst = fs.lstatSync(dir);
  if (!lst.isDirectory() || lst.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('PREWRITE_WRITER_DIR_UNSAFE', '目录不安全');
  let h = null;
  try {
    h = fs.openSync(dir, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const st = fs.fstatSync(h);
    if (!st.isDirectory() || st.dev !== lst.dev || st.ino !== lst.ino || st.mode !== lst.mode) fail('PREWRITE_WRITER_DIR_UNSAFE', '目录 fd 身份不一致');
    fs.fsyncSync(h);
  } catch (e) { if (e?.code?.startsWith('PREWRITE_')) throw e; fail('PREWRITE_WRITER_FSYNC_FAILED', '目录 fsync 失败'); }
  finally { if (h !== null) { try { fs.closeSync(h); } catch { /* ignore */ } } }
}
function readExisting(file, { allowLinked = false } = {}) {
  let lst; try { lst = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; fail('PREWRITE_WRITER_UNAVAILABLE', 'final lstat 不可读（仅 ENOENT 视为 absent）'); }
  if (!lst.isFile() || lst.isSymbolicLink() || (lst.nlink !== 1 && !(allowLinked && lst.nlink === 2))) fail('PREWRITE_WRITER_CORRUPT', 'final 不是 regular single-link');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.dev !== lst.dev || pre.ino !== lst.ino || pre.size !== lst.size || pre.size > MAX_BYTES) fail('PREWRITE_WRITER_CORRUPT', 'final 身份/size 不安全');
    const buf = Buffer.allocUnsafe(pre.size); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, pos, pre.size - pos, pos); if (n <= 0) fail('PREWRITE_WRITER_CORRUPT', 'final EOF'); pos += n; }
    const post = fs.fstatSync(fd); if (!same(post, pre)) fail('PREWRITE_WRITER_CORRUPT', 'final 读取期间变化');
    return buf;
  } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

export function persistPreFirstWriteEvidence({ journalRoot, plan, evidence, locks, lockToken, now = Date.now } = {}) {
  if (typeof now !== 'function') fail('PREWRITE_WRITER_SCHEMA', 'clock 非法');
  canonicalRoot(journalRoot);
  const validation = validatePreFirstWritePublicationEvidence({ plan, evidence });
  if (validation.authorization || validation.publicationAuthorized || validation.startAuthorized) fail('PREWRITE_WRITER_AUTH_FORBIDDEN', 'validator 不得授权');
  const canonical = canonicalEvidence(evidence);
  const body = `${JSON.stringify(canonical)}\n`; const bytes = Buffer.from(body, 'utf8');
  if (bytes.length > MAX_BYTES) fail('PREWRITE_WRITER_BOUND', 'evidence 超限');
  assertLease(locks, plan, lockToken, 'before');
  const instanceDir = path.join(journalRoot, plan.instanceId);
  fs.mkdirSync(instanceDir, { mode: 0o700, recursive: true });
  const idirSt = fs.lstatSync(instanceDir);
  if (!idirSt.isDirectory() || idirSt.isSymbolicLink() || fs.realpathSync(instanceDir) !== instanceDir) fail('PREWRITE_WRITER_DIR_UNSAFE', 'instance journal 目录不安全');
  const final = path.join(instanceDir, `${plan.journal.nonce}.pre-first-write.json`);
  let entries;
  try { entries = fs.readdirSync(instanceDir); } catch { fail('PREWRITE_WRITER_DIR_UNSAFE', 'instance journal 目录不可读'); }
  const tempLeftovers = entries.filter((n) => n.startsWith(TMP_PREFIX));
  const existing = readExisting(final, { allowLinked: tempLeftovers.length > 0 });
  if (existing) {
    const existingSha = sha(existing);
    const expectedSha = sha(bytes);
    if (existingSha !== expectedSha || existing.toString('utf8') !== body) {
      if (tempLeftovers.length) return Object.freeze({ status: 'final_corrupt_with_crash_leftover', finalPath: final, crashLeftover: true, replaced: false, authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true });
      fail('PREWRITE_WRITER_CORRUPT', '已存在 evidence 与本次 canonical evidence 不一致；绝不替换');
    }
    assertLease(locks, plan, lockToken, 'after-existing');
    return Object.freeze({
      status: tempLeftovers.length ? 'already_persisted_with_crash_leftover' : 'already_persisted',
      finalPath: final, evidenceSha256: existingSha, crashLeftover: tempLeftovers.length > 0, replaced: false,
      authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: true,
    });
  }
  if (tempLeftovers.length) fail('PREWRITE_WRITER_CRASH_LEFTOVER', '存在 crash leftover temp；不替换/不清理');
  const tmp = path.join(instanceDir, `${TMP_PREFIX}${randomUUID()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    let pos = 0;
    while (pos < bytes.length) { const n = fs.writeSync(fd, bytes, pos, bytes.length - pos, pos); if (n <= 0) fail('PREWRITE_WRITER_WRITE_FAILED', '写入无进展'); pos += n; }
    fs.fchmodSync(fd, 0o444);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    const tmpSt = fs.lstatSync(tmp);
    if (!tmpSt.isFile() || tmpSt.isSymbolicLink() || tmpSt.size !== bytes.length || (tmpSt.mode & 0o777) !== 0o444) fail('PREWRITE_WRITER_METADATA_FAILED', 'temp metadata 不安全');
    try { fs.linkSync(tmp, final); } catch (e) { if (e.code === 'EEXIST') fail('PREWRITE_WRITER_FINAL_EXISTS', 'final 已存在；绝不替换'); throw e; }
    fsyncDirIdentity(instanceDir); fsyncDirIdentity(journalRoot);
    const finalLstat = fs.lstatSync(final);
    if (!finalLstat.isFile() || finalLstat.isSymbolicLink() || finalLstat.size !== bytes.length || (finalLstat.mode & 0o777) !== 0o444) fail('PREWRITE_WRITER_METADATA_FAILED', 'final metadata 不安全');
    const afterBytes = readExisting(final, { allowLinked: true }); if (!afterBytes || !afterBytes.equals(bytes)) fail('PREWRITE_WRITER_READBACK_FAILED', 'final readback 不一致');
    assertLease(locks, plan, lockToken, 'after');
    try { fs.unlinkSync(tmp); } catch { /* leftover temp is intentional evidence, never silently delete other paths */ }
    fsyncDirIdentity(instanceDir);
    const finalAfterUnlink = fs.lstatSync(final);
    if (!finalAfterUnlink.isFile() || finalAfterUnlink.isSymbolicLink() || finalAfterUnlink.nlink !== 1) fail('PREWRITE_WRITER_METADATA_FAILED', 'final 不是 single-link');
    return Object.freeze({
      status: 'persisted', finalPath: final, evidenceSha256: sha(bytes), crashLeftover: false, replaced: false,
      fsyncFile: true, fsyncDir: true, authorization: false, publicationAuthorized: false, startAuthorized: false, noWrites: false,
    });
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    throw error;
  }
}
